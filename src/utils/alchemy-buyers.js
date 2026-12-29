/**
 * Whether somebody would buy what an alchemy action makes, near the price its profit is figured at.
 *
 * A player who sells by listing is priced at the asking price, which nobody may be paying. The outputs are backed when
 * the best buy offers for them reach {@link MIN_BUYER_PERCENT}% of what the profit values them at, weighted by their
 * expected amounts, both before tax. One rule for every alchemy figure: the inventory dots and tooltip lines, Best
 * Items, the Lookup, the Queue alchemy walk, a tab sorted by alchemy profit, Alchemize and the Alchemy panel.
 *
 * Only what is sold is judged. Coins, kept outputs and the item a route is for need no buyer and count in full on
 * both sides; a returned copy of the input is no output; an output with no sell offer counts on neither side.
 *
 * Nothing is remembered here: the prices one pass reads live on the object {@link saleBuyers} hands out, so make a
 * new one per pass.
 */

import dataManager from '../core/data-manager.js';
import marketAPI from '../api/marketplace.js';
import { treasureTracker } from './bundle-bridge.js';
import { formatKMB } from './formatters.js';
import { isIronCowCharacter } from './ironcow-valuation.js';
import { getItemPriceInfo, getPricingMode, isPriceOverridden } from './market-data.js';
import { MIN_BUYER_PERCENT } from './profit-constants.js';
import {
    alchemyRunBasis,
    alchemySourceUnitCost,
    selfUseDecompose,
    selfUseTransmuteHeld,
    untaxedContainerValue,
} from './self-use-alchemy.js';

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
 * @returns {{listed: Object, offered: Object, unitOf: (hrid: string, level?: number, known?: number) => Object|null}
 *   |null} Null when the pricing mode already sells into buy offers. `known`: the listing's price where the caller
 *   holds it already ({@link listingPrice}), which spares the read
 */
export function makeBuyerPricing() {
    if (getPricingMode('profit', 'sell') === 'bid') return null;
    const containerDrops = (h) => dataManager.getInitClientData?.()?.openableLootDropMap?.[h] ?? null;
    const once = (read) => {
        const seen = new Map();
        return (hrid, level = 0, known = null) => {
            const key = level > 0 ? `${hrid}:${level}` : hrid;
            if (!seen.has(key)) seen.set(key, read(hrid, level, known));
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
    const bestOffer = (hrid, level) => {
        const bid = marketAPI.getPrice(hrid, level, { standing: true })?.bid;
        return bid > 0 ? bid : null;
    };
    const listed = once((hrid, level, known) =>
        known > 0 && !isPriceOverridden(hrid, level, 'sell') ? known : realPrice(hrid, 'sell', level)
    );
    // An offer for an output the figure counts as nothing would cover for one it does count
    const offered = once((hrid, level) => (listed(hrid, level) === null ? null : bestOffer(hrid, level)));
    const sides = { listed: sold(listed), offered: sold(offered) };
    // One sold copy on both sides, a crate by its contents; null for one the figure counts as nothing
    const unitOf = once((hrid, level, known) => {
        const asked = listed(hrid, level, known) ?? sides.listed.sellContainerValue(hrid)?.value ?? null;
        if (asked === null) return null;
        return { listed: asked, offered: offered(hrid, level) ?? sides.offered.sellContainerValue(hrid)?.value ?? 0 };
    });
    return { ...sides, unitOf };
}

/**
 * The prices one pass over alchemy figures judges its sales by.
 * @returns {{listed: Object, offered: Object}|null} Null where the rule does not apply: a player who sells into buy
 *   offers, or an Iron Cow, who sells nothing on the market
 */
export function saleBuyers() {
    try {
        return isIronCowCharacter() ? null : makeBuyerPricing();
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
 * {@link alchemyBacking} for a list of output lines, some of which may be kept, ignored or transmuted again.
 * @param {Array<Object>} lines - `{itemHrid, units, role, enhancementLevel, kept, ignored, retransmuted, value}` as
 *   `alchemyRunValue` lists them. `role` is `target`, `self`, `coin` or `output` (the default)
 * @param {Object|null} buyers - From {@link saleBuyers}
 * @param {number} [inputUnits=1] - The input copies the lines come from
 * @returns {{backed: boolean, buyersPay: number|null}} `buyersPay` is per input unit, sales and coins only. Backed,
 *   with nothing to say, when it cannot be told
 */
export function linesBacking(lines, buyers, inputUnits = 1) {
    if (!buyers) return NO_RULE;
    try {
        return judgeLines(lines, buyers, inputUnits);
    } catch (error) {
        console.error('[AlchemyBuyers] Judging the buy offers failed:', error);
        return NO_RULE;
    }
}

/**
 * Add one sold output to both sides.
 * @param {{listed: number, offered: number}} sums
 * @param {Object} buyers
 * @param {{itemHrid: string, enhancementLevel?: number}} sold
 * @param {number} units
 * @param {number|null} [listing] - Its listing's price, where known
 */
function addSale(sums, buyers, sold, units, listing = null) {
    // Coins at face; an output the figure counts as nothing on neither side
    const unit = sold.itemHrid === COIN_HRID ? COIN_UNIT : buyers.unitOf(sold.itemHrid, sold.enhancementLevel, listing);
    if (!unit) return;
    sums.listed += units * unit.listed;
    sums.offered += units * unit.offered;
}

/**
 * The body of {@link linesBacking}.
 * @param {Array<Object>} lines
 * @param {Object} buyers
 * @param {number} inputUnits
 * @returns {{backed: boolean, buyersPay: number}}
 */
function judgeLines(lines, buyers, inputUnits) {
    let unsold = 0;
    const sums = { listed: 0, offered: 0 };
    for (const line of lines || []) {
        if (!(line?.units > 0) || line.ignored) continue;
        // A returned copy goes back in unless the player chose otherwise for it
        if (line.role === 'self' && line.kept !== false) continue;
        if (line.role === 'target' || line.kept || line.retransmuted) {
            unsold += Math.max(0, Number(line.value) || 0);
        } else {
            addSale(sums, buyers, line, line.units);
        }
    }
    return {
        backed: covers(unsold + sums.listed, unsold + sums.offered),
        buyersPay: sums.offered / (inputUnits > 0 ? inputUnits : 1),
    };
}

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
 * The price of an output's listing, where a calculator's drop row says it is one: {@link realPrice} without the read.
 * @param {Object} drop - An entry of `dropRevenues`
 * @param {Object} result - The result it is from
 * @returns {number|null} Null where the row cannot tell: a bonus drop (an estimate is not flagged there), an
 *   estimated price, a shop's value
 */
function listingPrice(drop, result) {
    if (drop.isEssence || drop.isRare || drop.isShopValued) return null;
    // A result that keeps no list of its estimates cannot vouch for a price
    return result.estimatedOutputs?.includes(drop.itemHrid) === false ? drop.price : null;
}

/**
 * Whether buy offers cover what a calculator result says is sold.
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
        // Hundreds of rows a ranking: summed as they come, with no list built
        const sums = { listed: 0, offered: 0 };
        for (const drop of result.dropRevenues || []) {
            if (drop.isSelfReturn || !(drop.dropsPerHour > 0)) continue;
            addSale(sums, buyers, drop, drop.dropsPerHour / basis.actionsPerHour, listingPrice(drop, result));
        }
        return { backed: covers(sums.listed, sums.offered), buyersPay: sums.offered / basis.bulk };
    } catch (error) {
        console.error('[AlchemyBuyers] Judging the buy offers failed:', error);
        return NO_RULE;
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
