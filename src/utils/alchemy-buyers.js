/**
 * Whether somebody would buy what an alchemy action makes, near the price its profit is figured at.
 *
 * A player who sells by listing is priced at the asking price, which nobody may be paying. The outputs are backed when
 * the best buy offers for them reach {@link MIN_BUYER_PERCENT}% of what the profit values them at, weighted by their
 * expected amounts, both before tax. One rule for every alchemy figure: the inventory dots and tooltip lines, Best
 * Items, the Lookup, the Queue alchemy walk, a tab sorted by alchemy profit, Alchemize and the Alchemy panel.
 *
 * Only what is sold is judged. Coins, kept outputs, untradable capes and the item a route is for need no buyer and
 * count in full on both sides; a returned copy of the input is no output. A retransmuted output is judged by what its
 * copies end up sold as. An output with no sell offer counts at
 * whatever the figure credits it with: the calculator credits a usual value, so that needs a buyer too, and the Lookup
 * credits nothing. The dots and tooltip lines ({@link alchemyBacking}) credit nothing either and leave it out of both.
 *
 * Nothing is remembered here: the prices one pass reads live on the object {@link saleBuyers} hands out, so make a
 * new one per pass.
 */

import dataManager from '../core/data-manager.js';
import marketAPI from '../api/marketplace.js';
import { treasureTracker } from './bundle-bridge.js';
import { formatKMB } from './formatters.js';
import { isIronCowCharacter } from './ironcow-valuation.js';
import { getItemPriceInfo, getPricingMode } from './market-data.js';
import { MIN_BUYER_PERCENT } from './profit-constants.js';
import { calculatePriceAfterTax, calculateValueAfterTax } from './profit-helpers.js';
import {
    alchemyRunBasis,
    alchemySourceUnitCost,
    selfUseDecompose,
    selfUseTransmuteHeld,
    untaxedContainerValue,
} from './self-use-alchemy.js';
import { labyrinthTokenValueDetail } from './token-valuation.js';

const COIN_HRID = '/items/coin';
const COWBELL_HRID = '/items/cowbell';
const COIN_UNIT = Object.freeze({ listed: 1, offered: 1 });

/** The answer where no buyer is needed, or none could be looked for: never a mark */
const NO_RULE = Object.freeze({ backed: true, buyersPay: null });

/** The hover of every "buyers pay" / "no buy offers" note */
export const BUYERS_TITLE =
    `Buy offers for the outputs reach under ${MIN_BUYER_PERCENT}% of their value at your sell price. ` +
    "Buyers pay: what one unit's outputs bring at the best buy offers, before tax.";

/**
 * A cowbell's worth as the treasure tracker counts it: a bag of ten's sell price less the bag tax, split ten ways,
 * or 0 when the tracker is set to "Cowbells at zero". Null when that cannot be read (no bag price, no tracker).
 * @returns {number|null}
 */
export function cowbellWorth() {
    const worth = treasureTracker()?.cowbellWorth?.();
    return Number.isFinite(worth) ? worth : null;
}

/**
 * A price you could actually trade at, on one side: the order book's. A value-map
 * estimate is no listing, and neither is a player's custom price override — a route
 * costed on either could not be bought at the figure shown.
 * @param {string} hrid
 * @param {'buy'|'sell'} side - Which of the player's profit prices to read
 * @param {number} [enhancementLevel=0]
 * @returns {number|null}
 */
export function realPrice(hrid, side, enhancementLevel = 0) {
    // The player's profit pricing for this side (their mode and patient tick), the same
    // read the Profits lines and self-use lines make. A buy-side override is what the
    // calculator costs a catalyst or tea with, so the override checked is this side's.
    const info = getItemPriceInfo(hrid, { context: 'profit', side, marketQuote: true, enhancementLevel });
    if (info.price === null || info.price === undefined || info.source !== 'book') return null;
    return info.price;
}

/**
 * The two output pricings {@link alchemyBacking} compares, before tax: the player's sell side and the best buy offer
 * on the board. Each price is read once per object.
 * @returns {{listed: Object, offered: Object, unitOf: Function, creditedUnitOf: Function}|null} Null when the pricing
 *   mode already sells into buy offers. `unitOf(hrid, level)` is one sold copy on both sides, by its listing (nothing
 *   without one); `creditedUnitOf(hrid, level, credited, opened)` by what the figure credits it with; `tokenBid()`
 *   is what one Labyrinth Token brings through the shop item somebody pays most for, per token
 */
export function makeBuyerPricing() {
    if (getPricingMode('profit', 'sell') === 'bid') return null;
    const containerDrops = (h) => dataManager.getInitClientData?.()?.openableLootDropMap?.[h] ?? null;
    const once = (read) => {
        const seen = new Map();
        return (hrid, level = 0) => {
            const key = level > 0 ? `${hrid}:${level}` : hrid;
            if (!seen.has(key)) seen.set(key, read(hrid, level));
            return seen.get(key);
        };
    };
    const sold = (priceAt) => {
        // `sellOf` is handed to callers that pass more than an hrid, so the level stays out of it
        const sellOf = (hrid) => priceAt(hrid);
        // Coins and cowbells have no book: worth the same on both sides
        const priceOf = (hrid) => (hrid === COIN_HRID ? 1 : hrid === COWBELL_HRID ? cowbellWorth() : priceAt(hrid));
        const sellContainerValue = once((hrid) => untaxedContainerValue(hrid, { containerDrops, priceOf }));
        return { priceOf: sellOf, sellOf, sellContainerValue, isWanted: () => false };
    };
    // The order as it stands, not a value: a price moved into the tradable range is one nobody offered
    const bids = once((hrid, level) => {
        const bid = marketAPI.getPrice(hrid, level, { standing: true })?.bid;
        return bid > 0 ? bid : null;
    });
    const listed = once((hrid, level) => realPrice(hrid, 'sell', level));
    // An offer for an output the dots' figure counts as nothing would cover for one it does count
    const offered = once((hrid, level) => (listed(hrid, level) === null ? null : bids(hrid, level)));
    const sides = { listed: sold(listed), offered: sold(offered) };
    const toBuyers = sold(bids);
    const credit = sold(
        once(
            (hrid, level) => getItemPriceInfo(hrid, { context: 'profit', side: 'sell', enhancementLevel: level }).price
        )
    );
    // A crate without an offer of its own is worth its contents
    const bidFor = (hrid, level) => bids(hrid, level) ?? toBuyers.sellContainerValue(hrid)?.value ?? 0;
    const unitOf = once((hrid, level) => {
        const worth = listed(hrid, level) ?? sides.listed.sellContainerValue(hrid)?.value ?? 0;
        // Counted as nothing, so its offer must not cover for an output that is counted
        return { listed: worth, offered: worth > 0 ? bidFor(hrid, level) : 0 };
    });
    const creditedUnitOf = (hrid, level, credited, opened) => {
        // The calculator's worth of a bonus crate is after its contents' tax, so its contents are counted here
        const contents = opened && credited > 0 ? (credit.sellContainerValue(hrid)?.value ?? null) : null;
        return { listed: contents ?? (credited > 0 ? credited : 0), offered: bidFor(hrid, level) };
    };
    const tokenBid = once(() => {
        const shop = dataManager.getInitClientData?.()?.labyrinthShopItemDetailMap;
        return labyrinthTokenValueDetail(shop, bids)?.value ?? 0;
    });
    return { ...sides, unitOf, creditedUnitOf, bidOf: bids, creditOf: credit.sellOf, tokenBid };
}

/**
 * The prices one pass over alchemy figures judges its sales by.
 * @returns {{listed: Object, offered: Object}|null} Null where the rule does not apply: a player who sells into buy
 *   offers, an Iron Cow, who sells nothing on the market, or prices not loaded yet, which say nothing about buyers
 */
export function saleBuyers() {
    try {
        return isIronCowCharacter() || marketAPI.isLoaded?.() === false ? null : makeBuyerPricing();
    } catch (error) {
        console.error('[AlchemyBuyers] Reading the buy offers failed:', error);
        return null;
    }
}

/**
 * What one action's outputs are worth at one set of sale prices: everything the route counts as made, the returned
 * copy of a transmute's input aside (it is not sold). Coins count at their face whatever the prices are.
 * @param {'decompose'|'transmute'|'coinify'} actionType
 * @param {Object} result - A calculator result
 * @param {Object} details - The input item's details
 * @param {Object} pricing - As `outputPricing` takes it, every output sold
 * @returns {number} Value per action; an output with no price adds nothing
 */
function outputsValue(actionType, result, details, pricing) {
    const basis = alchemyRunBasis(result);
    if (!basis) return 0;
    if (actionType === 'coinify') {
        const made = alchemySourceUnitCost(result, details, {
            ...pricing,
            actionType,
            targetHrid: COIN_HRID,
            inputPrice: 0,
        });
        return made ? made.targetPerAction + made.creditPerAction : 0;
    }
    if (actionType === 'decompose') {
        const step = selfUseDecompose(result, details, { ...pricing, ownUseCost: 0 });
        return step ? step.outputValuePerHour / basis.actionsPerHour : 0;
    }
    const table = details?.alchemyDetail?.transmuteDropTable || [];
    const others = { alchemyDetail: { transmuteDropTable: table.filter((drop) => drop.itemHrid !== result.itemHrid) } };
    const held = selfUseTransmuteHeld(result, others, { ...pricing, sellPrice: 0 });
    return held ? held.outputValuePerHour / basis.actionsPerHour : 0;
}

// The one comparison. A hair of slack, so exactly 70% is not lost to the sums' rounding
const covers = (listed, offered) => offered * 100 >= listed * MIN_BUYER_PERCENT * (1 - 1e-9);

/**
 * Whether buy offers cover a run's outputs, every one of them sold.
 * @param {string} actionType
 * @param {Object} result - A calculator result
 * @param {Object} details - The input item's details
 * @param {Object|null} buyers - From {@link makeBuyerPricing}; null backs every route
 * @returns {{backed: boolean, buyersPay: number|null}} `buyersPay` is per input unit
 */
export function alchemyBacking(actionType, result, details, buyers) {
    if (!buyers) return NO_RULE;
    const listed = outputsValue(actionType, result, details, buyers.listed);
    const offered = outputsValue(actionType, result, details, buyers.offered);
    return { backed: covers(listed, offered), buyersPay: offered / (alchemyRunBasis(result)?.bulk || 1) };
}

/**
 * What retransmuted copies end up sold as, as lines {@link linesBacking} reads.
 * @param {Array<{itemHrid: string, unitsPerHour: number, sellValue?: number|null}>} sells - What the retransmute sells
 *   (`retransmute-value.js`): `sellValue` is one copy's price after tax
 * @param {number} [copies=1] - The copies `unitsPerHour` is for one of
 * @param {(itemHrid: string) => Object} [more] - Further fields of an item's line
 * @returns {Array<Object>}
 */
export function resaleLines(sells, copies = 1, more = () => ({})) {
    return sells.map(({ itemHrid, unitsPerHour, sellValue }) => {
        const units = copies * unitsPerHour;
        return { itemHrid, units, value: units * (sellValue || 0), ...more(itemHrid) };
    });
}

/** The lines with each retransmuted output replaced by what it ends up sold as, where that is known */
const asSold = (lines) =>
    (lines || []).flatMap((line) =>
        line?.retransmuted && line.sells && line.units > 0 ? resaleLines(line.sells, line.units) : [line]
    );

/**
 * {@link alchemyBacking} for a list of output lines, some of which may be kept, ignored or transmuted again.
 * @param {Array<Object>} lines - `{itemHrid, units, role, enhancementLevel, kept, ignored, retransmuted, sells, value,
 *   credited}` as `alchemyRunValue` lists them. `role` is `target`, `self`, `coin` or `output` (the default);
 *   `credited` is one copy's price before tax where the figure counts something else than a listing; `sells` is what
 *   one retransmuted copy ends up sold as, and without it that output counts in full
 * @param {Object|null} buyers - From {@link saleBuyers}
 * @param {number} [inputUnits=1] - The input copies the lines come from
 * @returns {{backed: boolean, buyersPay: number|null}} `buyersPay` is per input unit, sales and coins only. Backed,
 *   with nothing to say, when it cannot be told
 */
export function linesBacking(lines, buyers, inputUnits = 1) {
    if (!buyers) return NO_RULE;
    try {
        const sums = { listed: 0, offered: 0, unsold: 0 };
        for (const line of asSold(lines)) {
            if (!counts(line)) continue;
            if (isSold(line)) addSale(sums, buyers, line, line.units, line.credited);
            else sums.unsold += Math.max(0, Number(line.value) || 0);
        }
        return verdict(sums, inputUnits);
    } catch (error) {
        console.error('[AlchemyBuyers] Judging the buy offers failed:', error);
        return NO_RULE;
    }
}

/**
 * {@link linesBacking} for a result counted with retransmuting: judged on what the whole plan ends up selling.
 * @param {Object} result - The plain calculator result the plan was worked from
 * @param {Object} plan - `retransmuteClockPlan`'s answer for it
 * @param {Array<{itemHrid: string, unitsPerHour: number}>|null} sells - `retransmutePlanSells(result, plan)`; without
 *   it the plain result is judged
 * @param {Object|null} buyers - From {@link saleBuyers}
 * @returns {{backed: boolean, buyersPay: number|null}}
 */
export function planBacking(result, plan, sells, buyers) {
    if (!buyers) return NO_RULE;
    if (!sells) return resultBacking(result, buyers);
    // The units are over the first attempts' hour and the extra attempts' time together
    const actions = result.actionsPerHour / (1 + plan.extraHours);
    const bulk = result.requirementCosts?.[0]?.count || 1;
    const lines = resaleLines(sells, 1, (itemHrid) => {
        const bonus = result.dropRevenues?.find(
            (drop) => drop.itemHrid === itemHrid && (drop.isRare || drop.isEssence)
        );
        return {
            isRare: bonus?.isRare,
            // What the plan credits a copy with, a usual price where nobody lists it
            credited: bonus ? bonus.price : (buyers.creditOf(itemHrid) ?? 0),
        };
    });
    return linesBacking(lines, buyers, actions * bulk);
}

/**
 * How much less the sold lines bring at the best buy offers than their `value` (after tax) says.
 * @param {Array<Object>} lines - As {@link linesBacking} reads them
 * @param {Object|null} buyers - From {@link saleBuyers}
 * @returns {number|null} Below 0 where buyers pay more; null when it cannot be told
 */
export function linesShortfall(lines, buyers) {
    if (!buyers) return null;
    try {
        let short = 0;
        for (const line of asSold(lines)) {
            if (!counts(line) || !isSold(line)) continue;
            // Sold straight to buyers, an output with no listing brings its buy offer
            const unit = unitFor(buyers, line, line.credited ?? 0);
            if (!unit.unsold) short += (Number(line.value) || 0) - line.units * earned(buyers, unit, line);
        }
        return short;
    } catch (error) {
        console.error('[AlchemyBuyers] Reading what buyers pay failed:', error);
        return null;
    }
}

// A returned copy goes back in unless the player chose otherwise for it
const counts = (line) => line?.units > 0 && !line.ignored && !(line.role === 'self' && line.kept !== false);
const isSold = (line) => line.role !== 'target' && !line.kept && !line.retransmuted;

/**
 * One sold copy on both sides, before tax.
 * @param {Object} buyers
 * @param {{itemHrid: string, enhancementLevel?: number, isRare?: boolean, isEssence?: boolean}} sold
 * @param {number|null} [credited] - What the figure credits a copy with; without it, its listing
 * @param {Object|null} [source] - What the value stands on when it is no price: `{sourceItemHrid}` for a Labyrinth
 *   Token's, or `{assumedCape}` for an untradable cape's, which is never sold and needs no buyer
 * @returns {{listed: number, offered: number, unsold?: boolean}}
 */
function unitFor(buyers, sold, credited, source = null) {
    if (source?.assumedCape) return { listed: credited, offered: credited, unsold: true };
    if (sold.itemHrid === COIN_HRID) return COIN_UNIT;
    if (typeof credited !== 'number') return buyers.unitOf(sold.itemHrid, sold.enhancementLevel);
    // A token buys any item of its shop, so its buyers are those of whichever one brings the most a token
    if (source) return { listed: credited, offered: buyers.tokenBid() };
    return buyers.creditedUnitOf(sold.itemHrid, sold.enhancementLevel, credited, sold.isRare || sold.isEssence);
}

/** What one copy sold to the best buy offer pays: coins as they are, a sale after tax, a crate its contents' worth */
function earned(buyers, unit, sold) {
    if (sold.itemHrid === COIN_HRID) return 1;
    if (!(unit.offered > 0)) return 0;
    const ownBid = buyers.bidOf(sold.itemHrid, sold.enhancementLevel) !== null;
    return ownBid ? calculatePriceAfterTax(unit.offered) : calculateValueAfterTax(unit.offered);
}

/**
 * Add one sold output to both sides.
 * @param {{listed: number, offered: number, unsold: number}} sums
 * @param {Object} buyers
 * @param {Object} sold - As {@link unitFor} reads it
 * @param {number} units
 * @param {number|null} [credited]
 * @param {Object|null} [source]
 */
function addSale(sums, buyers, sold, units, credited, source) {
    const unit = unitFor(buyers, sold, credited, source);
    if (unit.unsold) {
        sums.unsold += units * unit.listed;
        return;
    }
    sums.listed += units * unit.listed;
    sums.offered += units * unit.offered;
}

const verdict = (sums, inputUnits) => ({
    backed: covers(sums.unsold + sums.listed, sums.unsold + sums.offered),
    buyersPay: sums.offered / (inputUnits > 0 ? inputUnits : 1),
});

/**
 * Where a route to an item stands before its saving decides: one that saves with real buyers for what it sells, one
 * that saves only at the asking price, one that saves nothing, one with no figure.
 * @param {{netSaved: number|null, backed?: boolean}} row
 * @param {boolean} priced - Whether the item has a buy price to save against; without one no route has a saving
 * @returns {number} Lower first
 */
export function savingTier(row, priced) {
    const covered = row.backed === false ? 1 : 0;
    if (!priced) return covered;
    if (row.netSaved === null || row.netSaved === undefined) return 3;
    return row.netSaved > 0 ? covered : 2;
}

/**
 * Every sale a calculator result counts, per hour. An output it could not price is not among its drops; what buyers
 * offer for one still comes in, so it is read off the item's own table.
 * @param {Object} result
 * @param {(sold: Object, perHour: number, credited: number, source: Object|null) => void} visit
 */
function eachSale(result, visit) {
    for (const drop of result.dropRevenues || []) {
        if (drop.isSelfReturn || !(drop.dropsPerHour > 0)) continue;
        const isDrop = (value) => value.itemHrid === drop.itemHrid;
        const source = result.assumedCapes?.some(isDrop)
            ? { assumedCape: true }
            : drop.isShopValued
              ? (result.shopValuedOutputs?.find(isDrop) ?? null)
              : null;
        visit(drop, drop.dropsPerHour, drop.price, source);
    }
    if (!result.unpricedOutputs?.length) return;
    const alchemy = dataManager.getItemDetails?.(result.itemHrid)?.alchemyDetail;
    const rows = { transmute: alchemy?.transmuteDropTable, decompose: alchemy?.decomposeItems }[result.actionType];
    const { actionsPerHour, bulk, successRate } = alchemyRunBasis(result);
    for (const row of rows || []) {
        if (row.itemHrid === result.itemHrid || !result.unpricedOutputs.includes(row.itemHrid)) continue;
        const each = result.actionType === 'transmute' ? (row.dropRate * (row.minCount + row.maxCount)) / 2 : row.count;
        const perHour = each * bulk * successRate * actionsPerHour;
        if (perHour > 0) visit({ itemHrid: row.itemHrid }, perHour, 0, null);
    }
}

/**
 * Whether buy offers cover what a calculator result says is sold, at whatever it credits each output with.
 * @param {Object|null} result - A result of any of the four alchemy calculators
 * @param {Object|null} buyers - From {@link saleBuyers}
 * @returns {{backed: boolean, buyersPay: number|null}} Backed, with nothing to say, where nothing is sold (the
 *   personal-use switch) or it cannot be told
 */
export function resultBacking(result, buyers) {
    if (!buyers || !result || result.excludeSellTax) return NO_RULE;
    try {
        const basis = alchemyRunBasis(result);
        if (!basis) return NO_RULE;
        const sums = { listed: 0, offered: 0, unsold: 0 };
        eachSale(result, (sold, perHour, credited, source) =>
            addSale(sums, buyers, sold, perHour / basis.actionsPerHour, credited, source)
        );
        return verdict(sums, basis.bulk);
    } catch (error) {
        console.error('[AlchemyBuyers] Judging the buy offers failed:', error);
        return NO_RULE;
    }
}

/**
 * A result's profit per hour with everything it sells sold straight to the best buy offers, the same setup and input.
 * An output nobody bids on brings nothing, where the calculator's own figure at buyers' prices (`resultAtBuyersPrices`)
 * counts a usual price for it.
 * @param {Object} result
 * @param {Object|null} buyers - From {@link saleBuyers}
 * @returns {number|null} Null when it cannot be told
 */
export function profitToBuyers(result, buyers) {
    if (!buyers || !result || !Number.isFinite(result.profitPerHour) || !alchemyRunBasis(result)) return null;
    try {
        let perHour = result.profitPerHour;
        eachSale(result, (sold, units, credited, source) => {
            const unit = unitFor(buyers, sold, credited, source);
            if (!unit.unsold && sold.itemHrid !== COIN_HRID) {
                perHour += units * earned(buyers, unit, sold) - (Number(sold.revenuePerHour) || 0);
            }
        });
        return perHour;
    } catch (error) {
        console.error('[AlchemyBuyers] Reading what buyers pay failed:', error);
        return null;
    }
}

/**
 * The note on a figure real buyers do not cover, in the item tooltip's words.
 * @param {{backed?: boolean, buyersPay?: number|null}|null|undefined} backing
 * @returns {string} '' for a covered one
 */
export function buyersText(backing) {
    if (backing?.backed !== false) return '';
    return backing.buyersPay > 0 ? `buyers pay ${formatKMB(backing.buyersPay, 2)}/unit` : 'no buy offers';
}
