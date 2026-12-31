/**
 * Talisman orb crafting cost
 *
 * What one talisman orb costs to craft from its recipe, so an orb with no market listing can still carry a coin
 * price. Inputs are priced at their buy-side market quote (as the orbs are) and the artisan tea reduction is applied the way
 * refined-item-cost.js does. Essence and rare-crate drops and crafting time are ignored.
 *
 * Never a partial sum: an input with no price means the orb has no recipe price. An input with only an estimate counts
 * as unpriced unless the caller asks for estimates.
 */

import dataManager from '../core/data-manager.js';
import { calculateArtisanBonus } from './material-calculator.js';
import { getItemPriceInfo } from './market-data.js';

/** Cached output-hrid → actions map, rebuilt when game data changes */
let actionsByOutput = null;
let actionsSource = null;

/**
 * Every action that outputs an item, from game data (scanned once per game-data load).
 * @param {string} itemHrid
 * @returns {Object[]}
 */
export function findActionsOutputting(itemHrid) {
    const actions = dataManager.getInitClientData()?.actionDetailMap || null;
    if (!actions) return [];
    if (actionsByOutput === null || actionsSource !== actions) {
        actionsByOutput = new Map();
        actionsSource = actions;
        for (const action of Object.values(actions)) {
            for (const output of action.outputItems || []) {
                if (!actionsByOutput.has(output.itemHrid)) actionsByOutput.set(output.itemHrid, []);
                actionsByOutput.get(output.itemHrid).push(action);
            }
        }
    }
    return actionsByOutput.get(itemHrid) || [];
}

/** A buy price under this share of what the item costs right away is a lowball offer: nobody sells into it */
export const LOWBALL_SHARE = 0.5;

/** A quote's price when a live listing or the player's own price set it, else null */
const realPrice = (quote) =>
    quote && (quote.source === 'book' || quote.source === 'custom') && quote.price > 0 ? quote.price : null;

/**
 * What an item is bought at on the market: the buy quote of the player's pricing mode, and the sell offer beside it.
 * Only a live listing or the player's own price counts. A vendor, coinify or other liquidation value (an Iron Cow's
 * valuation) and any estimate are not market prices.
 * @param {string} hrid
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped; injectable for tests
 * @returns {{price: number|null, own: boolean, ask: number|null, estimate: number|null}} `estimate` is what the
 *   price reader gives for a side nobody offers (the average paid or the game's value)
 */
export function marketBuyQuote(hrid, priceInfo = getItemPriceInfo) {
    try {
        const options = { context: 'profit', side: 'buy', marketQuote: true };
        const quote = priceInfo(hrid, options);
        const offer = priceInfo(hrid, { ...options, mode: 'ask' });
        const ask = realPrice(offer);
        return {
            price: realPrice(quote) ?? ask,
            own: quote?.source === 'custom' && quote.price > 0,
            ask,
            estimate: offer?.source === 'value' && offer.price > 0 ? offer.price : null,
        };
    } catch (error) {
        console.error('[TalismanOrbRecipeCost] Pricing an item failed:', error);
        return { price: null, own: false, ask: null, estimate: null };
    }
}

/**
 * A recipe input's price, read the same way the orbs are, so crafted orbs and market orbs share one scale. A buy
 * offer far under the sell offer gives way to the sell offer.
 * @param {string} hrid
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped; injectable for tests
 * @returns {number|null}
 */
export function marketInputPrice(hrid, priceInfo = getItemPriceInfo) {
    const { price, own, ask } = marketBuyQuote(hrid, priceInfo);
    return !own && price < ask * LOWBALL_SHARE ? ask : price;
}

/**
 * {@link marketInputPrice}, with the estimate for an input nobody sells.
 * @param {string} hrid
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped
 * @returns {number|null}
 */
export function estimatedInputPrice(hrid, priceInfo = getItemPriceInfo) {
    return marketInputPrice(hrid, priceInfo) ?? marketBuyQuote(hrid, priceInfo).estimate;
}

/**
 * Whether the character's own level meets a recipe's requirement (teas not counted). Unknown skills count as no.
 * @param {Object} action
 * @returns {boolean}
 */
export function hasRecipeLevel(action) {
    const need = action?.levelRequirement;
    if (!need?.skillHrid) return true;
    const skill = (dataManager.getSkills?.() || []).find((entry) => entry.skillHrid === need.skillHrid);
    return (skill?.level || 0) >= (need.level || 0);
}

/**
 * Coins to craft one orb, or null when it has no recipe or any input is unpriced.
 * @param {string} orbHrid
 * @param {Object} [options]
 * @param {Set<string>} [options.orbHrids] - Every talisman orb; an input that is itself an orb is priced by its
 *   `priceOrb` only: this function never looks into its recipe (`orbWeights` feeds crafting costs back in)
 * @param {boolean} [options.estimates] - Price an input nobody sells at its estimate (average paid or game value)
 * @param {Function} [options.priceInput] - (hrid) => number|null, buy-side unit price
 * @param {Function} [options.priceOrb] - (hrid) => number|null, an orb's price (market, or its own crafting cost)
 * @param {Function} [options.artisanBonus] - (action) => 0..1
 * @param {Function} [options.craftable] - (action) => boolean, a recipe it refuses is skipped
 * @returns {number|null}
 */
export function orbRecipeCost(orbHrid, options = {}) {
    const {
        orbHrids = new Set(),
        estimates = false,
        priceInput = estimates ? (hrid) => estimatedInputPrice(hrid) : (hrid) => marketInputPrice(hrid),
        priceOrb = () => null,
        artisanBonus = calculateArtisanBonus,
        craftable = () => true,
    } = options;
    let best = null;
    for (const action of findActionsOutputting(orbHrid)) {
        const outputCount = (action.outputItems || []).find((o) => o.itemHrid === orbHrid)?.count || 0;
        if (!(outputCount > 0) || !craftable(action)) continue;
        const bonus = Number(artisanBonus(action)) || 0;
        let cost = 0;
        let complete = (action.inputItems || []).length > 0;
        for (const input of action.inputItems || []) {
            const count = input.count || 0;
            if (input.itemHrid === '/items/coin') {
                cost += count * (1 - bonus);
                continue;
            }
            const price = orbHrids.has(input.itemHrid) ? priceOrb(input.itemHrid) : priceInput(input.itemHrid);
            if (!(price > 0)) {
                complete = false;
                break;
            }
            cost += price * count * (1 - bonus);
        }
        if (complete && action.upgradeItemHrid) {
            const base = orbHrids.has(action.upgradeItemHrid)
                ? priceOrb(action.upgradeItemHrid)
                : priceInput(action.upgradeItemHrid);
            if (base > 0) cost += base;
            else complete = false;
        }
        if (!complete || !(cost > 0)) continue;
        const perOrb = cost / outputCount;
        if (best === null || perOrb < best) best = perOrb;
    }
    return best;
}
