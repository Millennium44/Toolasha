/**
 * Refined-item cost resolution.
 *
 * A refined item (`..._refined`, the ★ skilling capes) is frequently untradable
 * or simply unlisted, so the marketplace has nothing to say about it. Costing it
 * at 0 is the one answer that is certainly wrong: the cape was made, and the
 * refinement materials it swallowed are priced. This module resolves what a
 * refined item actually cost to obtain — the cheaper of a live listing and the
 * refinement craft — and reports which of the two answered, so a caller can name
 * the basis rather than present an inexplicable figure.
 *
 * It is deliberately free of caller state: every price lookup is injectable, so
 * the philo calculator can keep its own pricing mode, patient tick, Iron Cow
 * book and overrides while the history viewers use plain market pricing, and
 * both still compute the cost the same way.
 */

import dataManager from '../core/data-manager.js';
import { getItemPrice, getItemPriceInfo } from './market-data.js';
import { calculateArtisanBonus } from './material-calculator.js';
import { formatKMB, formatLargeNumber } from './formatters.js';
import { resolveItemPrice } from './profit-helpers.js';
import { CAPE_BASE_VALUE_ZERO, getCapeBaseValueMode, isUntradableCape } from './untradable-cape.js';

/** Cached output-hrid → refinement action map, rebuilt when game data changes */
let refineActionByOutput = null;
let refineActionSource = null;

/**
 * Whether an hrid names a refined (★) item.
 * @param {string} itemHrid - Item HRID
 * @returns {boolean} True for `..._refined`
 */
export function isRefinedItem(itemHrid) {
    return typeof itemHrid === 'string' && itemHrid.endsWith('_refined');
}

/**
 * The upgrade action that produces a refined item, from game data.
 * @param {string} itemHrid - Refined item HRID
 * @returns {Object|null} Action detail, or null when nothing produces it
 */
export function findRefinementAction(itemHrid) {
    const actions = dataManager.getInitClientData()?.actionDetailMap || null;
    if (!actions) return null;
    if (refineActionByOutput === null || refineActionSource !== actions) {
        refineActionByOutput = new Map();
        refineActionSource = actions;
        for (const action of Object.values(actions)) {
            for (const output of action.outputItems || []) {
                if (isRefinedItem(output.itemHrid) && !refineActionByOutput.has(output.itemHrid)) {
                    refineActionByOutput.set(output.itemHrid, action);
                }
            }
        }
    }
    return refineActionByOutput.get(itemHrid) || null;
}

/**
 * Item name from game data, for breakdown lines.
 * @param {string} itemHrid - Item HRID
 * @returns {string} Display name
 */
function defaultItemName(itemHrid) {
    const itemData = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
    return itemData?.name || itemHrid.replace('/items/', '').replaceAll('_', ' ');
}

/**
 * Default buy-side price for one unit of a refinement material.
 * @param {string} itemHrid - Item HRID
 * @returns {number|null} Price, or null when unpriced
 */
function defaultPriceMaterial(itemHrid) {
    const resolved = resolveItemPrice(itemHrid, { side: 'buy', context: 'profit' });
    return resolved.missing || resolved.partial || !(resolved.price > 0) ? null : resolved.price;
}

/**
 * Default acquisition price for the base item a refinement upgrades: the player's Buy side, like the
 * materials beside it.
 * @param {string} itemHrid - Item HRID
 * @returns {number|null} Price, or null when unpriced
 */
function defaultPriceBase(itemHrid) {
    const resolved = resolveItemPrice(itemHrid, { side: 'buy', context: 'profit' });
    return resolved.missing || resolved.partial || !(resolved.price > 0) ? null : resolved.price;
}

/**
 * Resolve the crafting cost of a refined item: the market cost of the
 * refinement materials its upgrade action consumes, plus the acquisition cost of
 * the base item being refined. Bases with no resolvable price (skilling capes,
 * which the player already owns) contribute nothing, and say so in `baseNote`.
 *
 * Artisan tea reduces the materials a craft consumes; the game's own requirement
 * line shows the reduced figure (88.9 shards, not 100), and a craft estimate
 * priced at the raw recipe overstates the cost by the whole bonus. The coin fee is
 * reduced the same way, as the profit calculator reduces every input row.
 *
 * @param {string} itemHrid - Refined item HRID
 * @param {Object} [options] - Price injection
 * @param {Function} [options.priceMaterial] - (hrid) => number|null, buy-side unit price of a material
 * @param {Function} [options.priceBase] - (hrid) => number|null, acquisition price of a tradable base
 * @param {Function} [options.getItemName] - (hrid) => string, for breakdown lines
 * @param {boolean} [options.includeBase=true] - False when the caller already holds the base item, so
 *   only the materials and coins are priced
 * @returns {{cost: number, baseNote: string|null, lines: string[], items: Array<{itemHrid: string, count: number}>}|null}
 *   Craft cost, or null when not resolvable. `items` is the materials to buy (coins excluded) at their
 *   artisan-reduced counts, the structured form of `lines`
 */
export function computeRefinementCraftCost(itemHrid, options = {}) {
    const {
        priceMaterial = defaultPriceMaterial,
        priceBase = defaultPriceBase,
        getItemName = defaultItemName,
        includeBase = true,
    } = options;

    const action = findRefinementAction(itemHrid);
    if (!action) return null;

    const artisanBonus = calculateArtisanBonus(action);
    const lines = [];
    const items = [];
    let cost = 0;
    for (const input of action.inputItems || []) {
        const count = input.count || 0;
        if (input.itemHrid === '/items/coin') {
            // Artisan Tea reduces the coin fee too (measured live), the same as profit-calculator
            const fee = count * (1 - artisanBonus);
            cost += fee;
            if (fee > 0) lines.push(`${formatLargeNumber(Math.round(fee))} coins`);
            continue;
        }
        const price = priceMaterial(input.itemHrid);
        if (price === null || price === undefined) return null;
        const effective = count * (1 - artisanBonus);
        cost += price * effective;
        items.push({ itemHrid: input.itemHrid, count: effective });
        const countText = artisanBonus > 0 ? `${effective.toFixed(1)} (${count} less artisan)` : `${count}`;
        lines.push(
            `${countText} × ${getItemName(input.itemHrid)} @ ${formatLargeNumber(price)} = ` +
                formatLargeNumber(Math.round(price * effective))
        );
    }

    let baseNote = null;
    if (includeBase && action.upgradeItemHrid) {
        const baseDetails = dataManager.getInitClientData()?.itemDetailMap?.[action.upgradeItemHrid];
        if (baseDetails?.isTradable !== true) {
            // The capes' bases are vendor items you bring yourself — no
            // market cost is the honest figure, and worth saying
            baseNote = 'untradable';
        } else {
            const base = priceBase(action.upgradeItemHrid);
            if (base !== null && base !== undefined && base > 0) {
                cost += base;
            } else {
                // A tradable base with no listing would silently understate
                // the craft cost; disclose rather than pretend
                baseNote = 'unpriced';
            }
        }
    }

    if (cost <= 0) return null;
    return { cost, baseNote, lines, items };
}

/**
 * Default buy-side market quote for a refined item at an enhancement level.
 * @param {string} itemHrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {number|null} Price, or null when unpriced
 */
function defaultQuoteAt(itemHrid, level) {
    const price = getItemPrice(itemHrid, { enhancementLevel: level, context: 'profit', side: 'buy' });
    return price > 0 ? price : null;
}

/**
 * Buy-side quote for a refined item, blind to an Iron Cow vendor/coinify
 * valuation.
 *
 * `getItemPriceInfo` consults Iron Cow before the market (deliberately — see
 * that module), so a `'vendor'` character's quote for an untradable-in-practice
 * refined cape is its vendor `sellPrice`: what it could be dumped for, not what
 * it cost to make. Feeding that into `resolveRefinedItemCost`'s cheaper-of-two
 * comparison let a 100K vendor figure beat an ~79M craft cost by 800x. Treating
 * it as no quote here lets the craft cost run and win instead. A real book quote
 * (or the game's official value-map estimate) is unaffected — this only ever
 * nulls out `'vendor'`/`'coinify'`.
 * @param {string} itemHrid - Refined item HRID
 * @param {number} level - Enhancement level
 * @returns {number|null} Price, or null when unpriced or off-market
 */
function craftPreferredQuoteAt(itemHrid, level) {
    const info = getItemPriceInfo(itemHrid, { enhancementLevel: level, context: 'profit', side: 'buy' });
    if (info.source === 'vendor' || info.source === 'coinify') return null;
    return info.price > 0 ? info.price : null;
}

/**
 * Resolve what one refined item costs to acquire, and what a returned copy of it
 * is worth back.
 *
 * The +0 quote is compared against crafting (base item + refinement materials)
 * and the cheaper path wins; capes are often listed only at low enhancement
 * levels, so those are scanned as a last resort — and a cost resolved that way is
 * flagged, because a +3 listing is not a cost basis a +0 action can be run at.
 * A craft whose tradable base has no price (`baseNote: 'unpriced'`) is a floor: it
 * is returned only when there is no quote at +0 to +5, and the caller has to say so.
 *
 * @param {string} itemHrid - Refined item HRID
 * @param {Object} [options] - Price injection
 * @param {Function} [options.quoteAt] - (level) => number|null, buy-side quote at an enhancement level
 * @param {Function} [options.sellQuote] - (hrid) => number, +0 sell value, for the enhanced-fallback self-return
 * @param {Object} [options.craft] - Options forwarded to {@link computeRefinementCraftCost}
 * @returns {{itemCost: number, selfReturnUnitValue: number, source: string, fallbackLevel: number,
 *   baseNote: string|null, breakdown: string[], craft: Object|null}|null} Cost basis, or null when
 *   nothing resolves. `craft` is the craft-path result whether or not it won the comparison.
 */
export function resolveRefinedItemCost(itemHrid, options = {}) {
    const { quoteAt = (level) => defaultQuoteAt(itemHrid, level), sellQuote, craft } = options;

    let itemCost = quoteAt(0);
    if (itemCost === undefined) itemCost = null;
    let source = itemCost === null ? null : 'market';
    let fallbackLevel = 0;
    let baseNote = null;
    let breakdown = [];

    const craftResult = computeRefinementCraftCost(itemHrid, craft);
    if (craftResult !== null) {
        baseNote = craftResult.baseNote;
        breakdown = craftResult.lines;
        // A craft missing its base's price is only part of a cost: it never stands before a real quote
        if (baseNote !== 'unpriced' && (itemCost === null || craftResult.cost < itemCost)) {
            itemCost = craftResult.cost;
            source = 'craft';
        }
    }

    for (let level = 1; level <= 5 && itemCost === null; level++) {
        const quote = quoteAt(level);
        if (quote !== null && quote !== undefined) {
            itemCost = quote;
            source = 'enhanced';
            fallbackLevel = level;
        }
    }

    if (itemCost === null && craftResult !== null) {
        itemCost = craftResult.cost;
        source = 'craft';
    }

    if (itemCost === null || itemCost === undefined) return null;

    // A self-return hands back a +0 item, never the enhanced listing the cost
    // basis had to borrow from, so credit it at the base item's own quote
    // (0 when the base has no market at all).
    let selfReturnUnitValue = itemCost;
    if (source === 'enhanced') {
        selfReturnUnitValue = sellQuote ? sellQuote(itemHrid) || 0 : 0;
    }

    return { itemCost, selfReturnUnitValue, source, fallbackLevel, baseNote, breakdown, craft: craftResult };
}

/**
 * Price a consumed input item, falling back to the refinement craft cost when
 * the market has nothing to say about it.
 *
 * A refined (★) item is often untradable, and costing it at 0 turns "unknown"
 * into "free" — the failure this exists to prevent. When nothing resolves the
 * price stays 0 but `unpriced` is set, so a caller can report an incomplete
 * figure rather than a confidently wrong one.
 *
 * @param {string} itemHrid - Input item HRID
 * @param {number|null} marketPrice - The price the caller's own market lookup produced
 * @param {Object} [options] - Options
 * @param {number} [options.enhancementLevel=0] - The session's enhancement level; the craft
 *   fallback is a +0 basis and is not applied above it
 * @param {string} [options.marketBasis='current buy'] - How to describe the market price
 * @param {string|null} [options.marketSource] - The `source` `getItemPriceInfo`/`getItemPrices`
 *   reported for `marketPrice` (`'vendor'`/`'coinify'` for an Iron Cow off-market valuation,
 *   `'book'`/`'value'`/`'custom'` for a real quote). A refined item's `'vendor'`/`'coinify'`
 *   figure is what it could be dumped for, not a cost basis, so it does not win over the
 *   refinement craft cost the way a real quote does — see `craftPreferredQuoteAt`.
 * @param {Function} [options.capeValue] - `getUntradableCapeValue` (features/enhancement/untradable-cape-value.js),
 *   injected so this util stays free of the enhancement tree. An untradable cape the market does not price
 *   is valued through it, the same figure every other panel shows (the cape setting, plus the refinement
 *   bill and enhancing cost where it has them). On the "base cape counts as nothing" setting that value is
 *   always a floor, so a +0 refined cape falls to its refinement bill (an unpriced material still leaves it
 *   unpriced) and an unrefined +0 cape costs a plain 0; the basis names the setting either way. A cape the
 *   setting does not explain stays unpriced.
 * @returns {{price: number, basis: string|null, unpriced: boolean}} Unit price and its basis
 */
export function priceInputWithRefinementFallback(itemHrid, marketPrice, options = {}) {
    const { enhancementLevel = 0, marketBasis = 'current buy', marketSource = null, capeValue = null } = options;
    const untradableCape = typeof capeValue === 'function' && isUntradableCape(itemHrid);
    const isOffMarketValuation = isRefinedItem(itemHrid) && (marketSource === 'vendor' || marketSource === 'coinify');

    if (marketPrice > 0 && !isOffMarketValuation) {
        return { price: marketPrice, basis: marketBasis, unpriced: false };
    }

    // The cape setting valuing the base cape at nothing is the player's own choice, not a missing price. A cape
    // value built on it comes back "partial" for that reason, and cannot tell it from a refinement material
    // nothing prices. The refinement bill below can (it refuses an unpriced material), so on that setting a
    // refined cape is costed by it, base cape left out as the player set, and the basis says so.
    const assumedZeroBase = untradableCape && getCapeBaseValueMode() === CAPE_BASE_VALUE_ZERO;
    let capeFloor = false;

    if (untradableCape) {
        try {
            const cape = capeValue(itemHrid, enhancementLevel, { context: 'profit' });
            if (cape?.value > 0 && !cape.partial) {
                return { price: cape.value, basis: 'untradable-cape value', unpriced: false };
            }
            capeFloor = Boolean(cape);
        } catch (error) {
            console.error('[RefinedItemCost] Failed to value untradable cape:', error);
        }
    }

    if (isRefinedItem(itemHrid) && enhancementLevel === 0 && (!untradableCape || (assumedZeroBase && capeFloor))) {
        try {
            const resolved = resolveRefinedItemCost(itemHrid, {
                quoteAt: (level) => craftPreferredQuoteAt(itemHrid, level),
            });
            // The materials alone, with a tradable base nothing prices, are not what the item cost
            if (resolved?.source === 'craft' && resolved.baseNote === 'unpriced') {
                return { price: 0, basis: null, unpriced: true };
            }
            if (resolved && resolved.itemCost > 0) {
                let basis = marketBasis;
                if (untradableCape) basis = 'refinement materials, base cape counted as nothing (cape setting)';
                else if (resolved.source === 'craft') basis = 'refinement craft cost';
                else if (resolved.source === 'enhanced') basis = `+${resolved.fallbackLevel} listing`;
                return { price: resolved.itemCost, basis, unpriced: false };
            }
        } catch (error) {
            console.error('[RefinedItemCost] Failed to resolve refinement cost:', error);
        }
    }

    // An unrefined cape on the "nothing" setting costs nothing because the player said so, not because a price
    // is missing: plain 0, and the basis says why
    if (assumedZeroBase && capeFloor && !isRefinedItem(itemHrid) && enhancementLevel === 0) {
        return { price: 0, basis: 'cape setting: base cape counted as nothing', unpriced: false };
    }

    // Craft did not resolve (no refinement action, an unpriced material); an
    // off-market valuation held back above is still better than nothing
    if (isOffMarketValuation && marketPrice > 0) {
        return { price: marketPrice, basis: marketBasis, unpriced: false };
    }

    return { price: 0, basis: null, unpriced: true };
}

/**
 * The "Inputs (…)" line of an alchemy history profit tooltip. It names the basis
 * the figure came from — a 79M craft cost appearing where the market says 0 is
 * otherwise inexplicable — and says outright when the input could not be priced,
 * so an incomplete profit never reads as a costless one.
 * @param {{netConsumed: number, inputCost: number, inputBasis: string|null, inputUnpriced: boolean,
 *   inputSavedUnits?: number, inputTodayUnits?: number, inputSavedMode?: string|null,
 *   inputTodayMode?: string|null}} detail
 *   A `computeSessionProfit` result
 * @returns {string} One tooltip line
 */
export function formatInputCostLine(detail) {
    if (detail.inputUnpriced) {
        return `Inputs (${detail.netConsumed}): unpriced — not counted, so this profit is incomplete`;
    }
    const cost = formatKMB(detail.inputCost, 1);
    const today = detail.inputTodayUnits || 0;
    const saved = detail.inputSavedUnits || 0;
    // A saved cost is not restated when the pricing mode changes; the line says so rather than hide it
    const modeNote =
        saved > 0 && detail.inputSavedMode && detail.inputTodayMode && detail.inputSavedMode !== detail.inputTodayMode
            ? ` [saved under ${detail.inputSavedMode} pricing; today's mode is ${detail.inputTodayMode}]`
            : '';
    // Priced when it was spent: the figure stands whatever the market does now
    if (today <= 0 && saved > 0) {
        return `Inputs (${detail.netConsumed} @ ${detail.inputBasis}, price saved at the time): −${cost}${modeNote}`;
    }
    // Part saved, part not (a run begun before costs were kept, or merged from such a run)
    if (today > 0 && saved > 0) {
        return (
            `Inputs (${detail.netConsumed}: ${Math.round(saved)} at the price saved at the time, ` +
            `${Math.round(today)} at today's price): −${cost}${modeNote}`
        );
    }
    // Nothing saved: today's market, which moves — said where the figure is read
    if (today > 0) {
        return `Inputs (${detail.netConsumed} @ ${detail.inputBasis}, at today's price — none was saved): −${cost}`;
    }
    return `Inputs (${detail.netConsumed} @ ${detail.inputBasis}): −${cost}`;
}

export default {
    isRefinedItem,
    priceInputWithRefinementFallback,
    formatInputCostLine,
    findRefinementAction,
    computeRefinementCraftCost,
    resolveRefinedItemCost,
};
