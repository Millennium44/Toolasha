/**
 * "Instead of selling": craft the item you hold into something that uses it.
 *
 * The tooltip's "Instead of selling" section compares one held unit with the alchemy actions. This is the
 * other way out of a held item: a recipe that consumes it, and the finished item sold (at +0, or enhanced to
 * +5 or +7 first). A Colossus Core is worth more as Colossus Plate Legs than as a core, or it is not, and the
 * player wants to know which without opening Craft & Enhance.
 *
 * ## The comparison
 *
 * The held units a craft uses are charged at what selling them would bring after tax (that is what crafting
 * gives up), every other input at its real ask, the crafting time and (for +N) the enhancing cost and time at
 * the player's gold rate. A route is shown when its profit per product, over selling the held units it uses,
 * is positive, and its value is shown per held unit: what one held unit becomes, against its sale.
 *
 * ## What is never guessed
 *
 * - A missing price is a missing route, never a 0: an input with no ask, a value-map estimate in place of an
 *   order, a product with no real order on your sell side at that level, a tea with no price, an enhancement run
 *   that cannot be quoted. The route (or that level) is left out.
 * - Held units short of what a craft needs are bought at the ask, not valued as held.
 * - A recipe the character cannot start yet is left out.
 *
 * ## Real buyers
 *
 * A player who sells by listing is priced at the asking price, which nobody may ever pay. A product (each
 * enhancement level by its own order book) is backed only when its best buy offer is at least
 * {@link MIN_BUYER_PERCENT}% of its lowest sell offer ({@link buyerBacking}). A route that is not backed never
 * lights the inventory dot and never displaces a backed one; the tooltip lists it last, in gray. A player who
 * sells into buy offers is priced from them, so every route is backed. The held item's own sale is not tested.
 *
 * The recipe math is the profit calculator's, read the way Craft & Enhance reads it (`craftUnitFigures`,
 * `evaluateLevel`), so the two surfaces cannot drift apart. The routes are worked out in the background and
 * cached per everything that moves them; the tooltip draws nothing until they are ready.
 *
 * The inventory's craft dot reads the same routes (`settleCraftDotRoutes`), plus one the tooltip does not
 * show: enhancing the held +0 copy itself and selling it. It has its own setting, so the read ignores the
 * tooltip line's.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import profitCalculator from './profit-calculator.js';
import { GOLD_RATE_SETTING, pricingSignature } from './alchemy-instead-of-buying.js';
import { quoteDirectEnhancement } from '../combat-sim/direct-enhancement-cost.js';
import { productionRecipes } from '../actions/production-arbitrage.js';
import {
    craftEnhanceFingerprint,
    craftEnhancePriceStamp,
    enhanceWithDrinks,
    enhancingDrinkCost,
} from '../actions/craft-enhance.js';
import { buildHeldPool, craftUnitFigures, evaluateLevel } from '../actions/craft-enhance-rank.js';
import { getAutoDetectedParams } from '../../utils/enhancement-config.js';
import { getItemPriceInfo, getPricingMode } from '../../utils/market-data.js';
import { canStartAction } from '../../utils/efficiency.js';
import { MIN_BUYER_PERCENT } from '../../utils/profit-constants.js';
import { calculatePriceAfterTax, outputTaxRate } from '../../utils/profit-helpers.js';
import {
    ARTISAN_MATERIAL_MODE,
    artisanInputTotal,
    getArtisanMaterialMode,
    usesWorstCaseRounding,
} from '../../utils/artisan-material-mode.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { yieldToEventLoop } from '../../utils/background-work.js';

export { MIN_BUYER_PERCENT };

/** The setting that draws the craft routes (a child of the "Instead of selling" setting) */
export const CRAFT_SELLING_SETTING = 'itemTooltip_craftInsteadOfSelling';

/** The enhancement levels a route is rated at besides +0 */
export const CRAFT_LEVELS = Object.freeze([0, 5, 7]);

/** Most routes shown, except that one unbacked route is kept on top when the backed ones fill it */
export const MAX_CRAFT_ROUTES = 3;

/** Most recipes costed for one item; backed products first, then the best-selling */
const MAX_RECIPES = 40;

/** Recipes costed before the main thread is handed back */
const BATCH_SIZE = 6;

/** The coin item is no input anyone holds */
const COIN_HRID = '/items/coin';

/** Trainee charms, which every other charm is enhanced with */
const TRAINEE_PREFIX = '/items/trainee_';

/**
 * Per item details map: every item to the recipes that consume it.
 * @type {WeakMap<Object, Map<string, Array<Object>>>}
 */
const consumerIndexCache = new WeakMap();

/**
 * Every item to the production recipes that consume it, as a direct input or as the upgrade item.
 *
 * `perCraft` is the recipe's printed count, summed over every line the item sits on (an item that is both an
 * input and the upgrade item counts both). Artisan can lower it per craft; the costing reads the calculator's
 * own lines for that. A recipe that makes the item it consumes is skipped.
 *
 * @param {Array<{actionHrid: string, action: Object, skill: Object, itemHrid: string}>} recipes - From
 *   `productionRecipes()`
 * @returns {Map<string, Array<{actionHrid: string, action: Object, skill: Object, itemHrid: string,
 *   perCraft: number}>>}
 */
export function buildConsumerIndex(recipes) {
    const index = new Map();
    for (const recipe of recipes || []) {
        const counts = new Map();
        for (const input of recipe.action?.inputItems || []) {
            if (!input?.itemHrid || input.itemHrid === COIN_HRID) continue;
            counts.set(input.itemHrid, (counts.get(input.itemHrid) || 0) + (Number(input.count || input.amount) || 1));
        }
        const upgrade = recipe.action?.upgradeItemHrid;
        if (upgrade && upgrade !== COIN_HRID) counts.set(upgrade, (counts.get(upgrade) || 0) + 1);
        for (const [itemHrid, perCraft] of counts) {
            if (itemHrid === recipe.itemHrid) continue;
            const list = index.get(itemHrid) || [];
            list.push({ ...recipe, perCraft });
            index.set(itemHrid, list);
        }
    }
    return index;
}

/**
 * The recipes that consume an item.
 * @param {string} itemHrid - The held item
 * @param {Object} gameData - The game's `initClientData` (the cache key)
 * @returns {Array<Object>} From {@link buildConsumerIndex}; empty for an item nothing consumes
 */
export function recipesConsuming(itemHrid, gameData) {
    if (!gameData) return [];
    let index = consumerIndexCache.get(gameData);
    if (!index) {
        index = buildConsumerIndex(productionRecipes());
        consumerIndexCache.set(gameData, index);
    }
    return index.get(itemHrid) || [];
}

/**
 * A real order-book sale after tax, or null: a value-map estimate, a player's custom price and a missing book
 * all answer null, which the ranking carries as "no quote" and never as 0.
 * @param {string} itemHrid - The item
 * @param {number} [level=0] - Enhancement level
 * @returns {number|null}
 */
export function bookSale(itemHrid, level = 0) {
    const price = bookSellPrice(itemHrid, level);
    if (price === null) return null;
    const net = calculatePriceAfterTax(price);
    return net > 0 ? net : null;
}

/**
 * The price a sale is figured at, before tax: the player's sell side on the book, held to the tradable range as every
 * profit figure holds it. Null without a real order.
 * @param {string} itemHrid - The item
 * @param {number} level - Enhancement level
 * @returns {number|null}
 */
function bookSellPrice(itemHrid, level) {
    const info = getItemPriceInfo(itemHrid, {
        enhancementLevel: level,
        context: 'profit',
        side: 'sell',
        marketQuote: true,
    });
    return info.price > 0 && info.source === 'book' ? info.price : null;
}

/**
 * Whether somebody would buy an item at close to the price a route sells it at: the best buy offer as it stands is
 * at least {@link MIN_BUYER_PERCENT}% of the sale price the profit uses (both before tax). Always true when the
 * pricing mode sells into buy offers, since the sale is then priced from one.
 * @param {string} itemHrid - The product
 * @param {number} [level=0] - Enhancement level, each with its own order book
 * @returns {{backed: boolean, buyersPay: number|null}} `buyersPay` is the best buy offer, null with none
 */
export function buyerBacking(itemHrid, level = 0) {
    // The offer as it stands, not a value: one moved into the tradable range is one nobody made
    const quote = marketAPI.getPrice(itemHrid, level, { standing: true });
    const buyersPay = quote?.bid > 0 ? quote.bid : null;
    if (getPricingMode('profit', 'sell') === 'bid') return { backed: true, buyersPay };
    // Whole numbers on both sides, so exactly 70% is not lost to rounding
    const sale = bookSellPrice(itemHrid, level);
    const backed = buyersPay !== null && sale !== null && buyersPay * 100 >= sale * MIN_BUYER_PERCENT;
    return { backed, buyersPay };
}

/**
 * Whether a calculator line is priced from a real order. A missing price, a value-map estimate, a player's custom
 * price and an upgrade item the calculator costs as crafted (its sub-inputs may rest on estimates) are none of
 * them a price anyone can buy at, so the route that needs one is left out.
 * @param {Object} material - One of the calculator's `materialCosts`
 * @returns {boolean}
 */
function bookPriced(material) {
    return !(material.missingPrice || material.estimatedPrice || material.customPrice || material.isCrafted);
}

/**
 * An item's real order-book buy price, or null: a value-map estimate, a player's custom price and a missing book
 * are none of them a price it can be bought at.
 * @param {string} itemHrid - The item
 * @returns {number|null}
 */
function bookBuyPrice(itemHrid) {
    const info = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy', marketQuote: true });
    return info.price > 0 && info.source === 'book' ? info.price : null;
}

/**
 * Whether an item has a real order-book buy price. The enhancement run's inputs are bought at it, so a run resting
 * on anything else is no route.
 * @param {string} itemHrid - The item
 * @returns {boolean}
 */
function bookBuyable(itemHrid) {
    return bookBuyPrice(itemHrid) !== null;
}

/**
 * Keeps an enhancement quote only when everything it buys has a real book price: every material but coins and
 * trainee charms (a fixed shop price), the protection item the plan spends and the enhancing drinks the run takes.
 * The quote itself accepts estimated and custom prices without saying so.
 * @param {Object|null} quote - From enhanceWithDrinks
 * @param {string} productHrid - The item being enhanced
 * @param {Object} gameData - The game's `initClientData`
 * @param {{drinks: string[]}} drinks - From enhancingDrinkCost
 * @returns {Object|null}
 */
function realBookQuote(quote, productHrid, gameData, drinks) {
    if (!quote) return null;
    for (const cost of gameData.itemDetailMap?.[productHrid]?.enhancementCosts || []) {
        // Trainee charms are never listed: the game's shop sells them at the fixed price the quote charges
        if (cost.itemHrid === COIN_HRID || cost.itemHrid.startsWith(TRAINEE_PREFIX)) continue;
        if (!bookBuyable(cost.itemHrid)) return null;
    }
    if (quote.protectFrom > 0 && quote.protectionItemHrid && !bookBuyable(quote.protectionItemHrid)) return null;
    if (quote.seconds > 0) {
        for (const drink of drinks.drinks || []) if (!bookBuyable(drink)) return null;
    }
    return quote;
}

/**
 * The cost of one craft's inputs, the held units at their sale value.
 *
 * Held units are drawn down across the lines the item sits on (an upgrade item and an input of the same item
 * cannot be held twice). A line's units beyond the stack are bought at that line's own buy price. Any other
 * input, even one the player also holds, is bought: it must have a real order price (see `bookPriced`), or the
 * whole bill is unknown.
 *
 * @param {Object} args - Inputs
 * @param {Array<Object>} args.materials - The calculator's `materialCosts`
 * @param {string} args.heldHrid - The item being sold
 * @param {number} args.heldSale - One held unit's sale value after tax
 * @param {number} args.heldCount - Units held (+0)
 * @param {(material: Object) => number} args.amountOf - Units one craft consumes of a line
 * @returns {{costPerCraft: number, heldPerCraft: number, coveredPerCraft: number, boughtHeldPerCraft: number,
 *   othersPerCraft: number}|null} Null when any line cannot be priced or no held unit is used
 */
export function priceCraftBill({ materials, heldHrid, heldSale, heldCount, amountOf }) {
    let remaining = Math.max(0, Number(heldCount) || 0);
    let cost = 0;
    let others = 0;
    let heldPerCraft = 0;
    let covered = 0;
    let bought = 0;
    for (const material of materials || []) {
        const units = Number(amountOf(material));
        if (!Number.isFinite(units) || units < 0) return null;
        if (material.itemHrid === heldHrid) {
            const take = Math.min(remaining, units);
            remaining -= take;
            const short = units - take;
            if (short > 1e-9) {
                // Units beyond the stack are bought: only a real ask prices them
                if (!bookPriced(material)) return null;
                const ask = Number(material.askPrice);
                if (!(ask > 0)) return null;
                cost += short * ask;
                bought += short;
            }
            cost += take * heldSale;
            covered += take;
            heldPerCraft += units;
            continue;
        }
        if (!bookPriced(material)) return null;
        const line = units === Number(material.amount) ? Number(material.totalCost) : Number(material.askPrice) * units;
        if (!Number.isFinite(line) || line < 0) return null;
        // A priced input that costs nothing is an unpriced one: coin lines cost their face, nothing else is free
        if (!(line > 0) && material.itemHrid !== COIN_HRID && units > 0) return null;
        cost += line;
        others += line;
    }
    if (!(covered > 0)) return null;
    return {
        costPerCraft: cost,
        heldPerCraft,
        coveredPerCraft: covered,
        boughtHeldPerCraft: bought,
        othersPerCraft: others,
    };
}

/**
 * Rate one recipe consuming the held item at each level; the levels that beat selling become routes.
 *
 * Per product: sale at the level, plus what the calculator counts beyond the sale (bonus drops), less the
 * inputs (held units at their sale value), the enhancement run and the time at the gold rate. That is the
 * profit over selling the held units the craft uses; per held unit it is divided by the units drawn from the
 * stack. A level counts only when it beats every lower level of the same recipe (a worse, longer route is no
 * choice). A level with real buyers is measured against the lower levels that have them too, so a higher figure
 * nobody pays cannot drop it.
 *
 * @param {Object} args - Inputs
 * @param {Object} args.recipe - From {@link recipesConsuming}
 * @param {Object} args.profit - The calculator's answer for the recipe
 * @param {string} args.heldHrid - The item being sold
 * @param {number} args.heldSale - One held unit's sale after tax
 * @param {number} args.heldCount - Units held (+0)
 * @param {number} args.goldPerHour - The player's gold rate
 * @param {number} args.taxRate - The market tax rate
 * @param {(material: Object) => number} args.amountOf - Units one craft consumes of a line
 * @param {(level: number) => number|null} args.saleAt - The product's sale after tax at a level, null without a
 *   real quote
 * @param {(level: number) => Object|null} args.enhanceAt - The enhancement run from +0 to a level (with drinks),
 *   null when it cannot be priced
 * @param {number[]} [args.levels] - The levels to rate
 * @param {(itemHrid: string) => boolean} [args.realPrice] - Whether a crafting drink's price is a real book price;
 *   an estimated or custom one would understate the craft cost
 * @param {(level: number) => {backed: boolean, buyersPay: number|null}} [args.backingAt] - Whether the product has
 *   real buyers at a level (see {@link buyerBacking})
 * @returns {Array<Object>} Routes, lowest level first
 */
export function rateCraftRecipe({
    recipe,
    profit,
    heldHrid,
    heldSale,
    heldCount,
    goldPerHour,
    taxRate,
    amountOf,
    saleAt,
    enhanceAt,
    levels = CRAFT_LEVELS,
    realPrice = () => true,
    backingAt = () => ({ backed: true, buyersPay: null }),
}) {
    if (!profit || (profit.actionHrid && profit.actionHrid !== recipe.actionHrid)) return [];
    // A tea with no price, or only an estimated or custom one, can understate the craft cost: unpriced, not cheap
    if ((profit.teaCosts || []).some((tea) => tea.missingPrice || !realPrice(tea.itemHrid))) return [];
    const bill = priceCraftBill({ materials: profit.materialCosts, heldHrid, heldSale, heldCount, amountOf });
    if (!bill) return [];
    const raw = craftUnitFigures({ materialCostPerAction: bill.costPerCraft, profit, taxRate });
    if (!raw || !(raw.secondsPerUnit > 0)) return [];
    // The calculator prices bonus drops (essence, rare finds) off the value map when no order exists, so they
    // can only lower a route here, never make one: a positive net is left out, a negative one counts
    const figures = { ...raw, otherNetPerUnit: Math.min(raw.otherNetPerUnit, 0) };
    const perCraftOutput = (Number(profit.outputAmount) || 1) * (1 + (Number(profit.gourmetBonus) || 0));
    // Units drawn from the stack per finished product, and what that product's inputs besides them cost
    const coveredPerProduct = bill.coveredPerCraft / perCraftOutput;
    const rate = Math.max(0, Number(goldPerHour) || 0);

    const routes = [];
    let bestGain = 0;
    let bestBackedGain = 0;
    for (const level of [...levels].sort((a, b) => a - b)) {
        const sale = saleAt(level);
        if (!(sale > 0)) continue;
        const enhance = level > 0 ? enhanceAt(level) : null;
        if (level > 0 && !enhance) continue;
        const rated = evaluateLevel({
            level,
            craftCostPerUnit: figures.craftCostPerUnit,
            unpricedInputs: [],
            secondsPerUnit: figures.secondsPerUnit,
            otherNetPerUnit: figures.otherNetPerUnit,
            craftXpPerUnit: null,
            enhance,
            saleAfterTax: sale,
        });
        if (rated.status !== 'ok' || !Number.isFinite(rated.profitPerUnit)) continue;
        const seconds = figures.secondsPerUnit + (enhance ? Number(enhance.seconds) || 0 : 0);
        const timeCost = (seconds / 3600) * rate;
        const profitPerProduct = rated.profitPerUnit - timeCost;
        const gain = profitPerProduct / coveredPerProduct;
        if (!(gain > 0) || !Number.isFinite(gain)) continue;
        const { backed, buyersPay } = backingAt(level);
        if (!(gain > (backed ? bestBackedGain : bestGain))) continue;
        bestGain = Math.max(bestGain, gain);
        if (backed) bestBackedGain = gain;
        routes.push({
            kind: 'craft',
            actionHrid: recipe.actionHrid,
            productHrid: recipe.itemHrid,
            level,
            backed,
            buyersPay,
            sellValue: heldSale,
            valuePerUnit: heldSale + gain,
            margin: gain,
            // Per product: the sale, the other inputs, the enhancing, the time
            productSale: sale,
            otherInputsPerProduct: bill.othersPerCraft / perCraftOutput,
            heldUnitsPerProduct: bill.heldPerCraft / perCraftOutput,
            coveredPerProduct,
            boughtHeldPerProduct: bill.boughtHeldPerCraft / perCraftOutput,
            enhanceCostPerProduct: enhance ? Number(enhance.cost) || 0 : 0,
            secondsPerProduct: seconds,
            timeCostPerProduct: timeCost,
            // The units one craft takes at most, for the tooltip to say what the route needs
            heldPerCraft: bill.heldPerCraft,
        });
    }
    return routes;
}

/**
 * The best few craft routes out of every recipe's.
 * @param {Array<Object>} routes - Every route from {@link rateCraftRecipe}
 * @param {number} [limit] - Most routes kept
 * @returns {Array<Object>} Routes with real buyers first, then the rest; best margin first within each. The rest
 *   take what the limit leaves, and the best of them is kept even when it leaves nothing
 */
export function bestCraftRoutes(routes, limit = MAX_CRAFT_ROUTES) {
    const best = [...routes].sort((a, b) => b.margin - a.margin);
    const backed = best.filter((route) => route.backed !== false).slice(0, limit);
    const unbacked = best.filter((route) => route.backed === false);
    return [...backed, ...unbacked.slice(0, Math.max(1, limit - backed.length))];
}

// ---- Live wiring ----

/** Per cache key: the finished routes */
const routeCache = new Map();
/** The state part of the keys held in {@link routeCache} */
let cachedState = null;
/**
 * Calculator answers and enhancement quotes under {@link cachedState}. One recipe consumes several held items,
 * so a whole bag costs each recipe once rather than once per item it takes.
 */
let stateMemo = createStateMemo();
/** Running background jobs, by cache key */
const jobs = new Map();
/** Bumped by clearCraftSellCache so a running job knows its work is void */
let epoch = 0;

/**
 * Forget every figure and void any running job (the feature's teardown, a character swap).
 * @returns {void}
 */
export function clearCraftSellCache() {
    routeCache.clear();
    stateMemo = createStateMemo();
    cachedState = null;
    jobs.clear();
    epoch += 1;
}

function createStateMemo() {
    return { profits: new Map(), enhance: new Map() };
}

/**
 * Drop everything worked out under another state.
 * @param {string} state - From {@link stateKey}
 * @returns {void}
 */
function syncState(state) {
    if (state === cachedState) return;
    routeCache.clear();
    stateMemo = createStateMemo();
    cachedState = state;
}

/**
 * The enhancement runs from +0 at the player's own bench, with their drinks, only where every buy has a real
 * book price. Memoized in `memo`, so a state change starts afresh.
 * @param {Object} gameData - The game's `initClientData`
 * @param {Object} memo - {@link stateMemo} as it was when the caller's run started
 * @returns {(productHrid: string, level: number) => Object|null}
 */
function enhanceQuoter(gameData, memo) {
    let bench = null;
    return (productHrid, level) => {
        const mapKey = `${productHrid}:${level}`;
        if (!memo.enhance.has(mapKey)) {
            if (!bench) {
                const params = getAutoDetectedParams();
                bench = { params, drinkCost: enhancingDrinkCost(params) };
            }
            const { params, drinkCost } = bench;
            memo.enhance.set(
                mapKey,
                realBookQuote(
                    enhanceWithDrinks(
                        // Protection is bought on the book: the shared rule would take a craft cost, or read an ask
                        // far above its bid as inflated and answer less than anyone sells at
                        quoteDirectEnhancement(productHrid, 0, level, gameData, {
                            params,
                            protectionPriceOf: bookBuyPrice,
                        }),
                        drinkCost
                    ),
                    productHrid,
                    gameData,
                    drinkCost
                )
            );
        }
        return memo.enhance.get(mapKey);
    };
}

/**
 * The most units of one item any consuming recipe takes in a craft, rounded up: the stack above it changes no
 * figure, so the cache key does not move when the stack does.
 * @param {Array<Object>} recipes - From {@link recipesConsuming}
 * @returns {number}
 */
function maxUnitsNeeded(recipes) {
    return recipes.reduce((most, recipe) => Math.max(most, Math.ceil(recipe.perCraft)), 0);
}

/**
 * Everything the routes of one held item depend on, as a key.
 * @param {string} itemHrid - The held item
 * @param {number} heldBucket - Units held, capped at what any recipe takes
 * @returns {string}
 */
function cacheKeyFor(itemHrid, heldBucket) {
    return stateKey(itemHrid, heldBucket).key;
}

/**
 * The key, and the part of it that is not the item or the stack: when that moves, every cached item is stale.
 * @param {string} itemHrid - The held item
 * @param {number} heldBucket - Units held, capped at what any recipe takes
 * @returns {{key: string, state: string}}
 */
function stateKey(itemHrid, heldBucket, prices = {}) {
    const params = getAutoDetectedParams();
    const state = [
        craftEnhanceFingerprint({
            targetLevel: 0,
            ownedMode: 'instead-of-selling',
            params,
            priceStamp: craftEnhancePriceStamp(),
            ...prices,
            heldDigest: '',
        }),
        pricingSignature(),
        Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0),
        CRAFT_LEVELS.join(','),
    ].join('|');
    return { key: `${itemHrid}|${heldBucket}|${state}`, state };
}

/**
 * Work out the craft routes for one held item. Everything it reads is passed in or read here once, and the
 * run is dropped (null) when the character or the key moved under it.
 *
 * @param {string} itemHrid - The held item
 * @param {Object} args - Inputs
 * @param {Object} args.gameData - The game's `initClientData`
 * @param {number} args.heldCount - Units held (+0)
 * @param {() => boolean} args.current - Whether the run is still wanted, asked after each await
 * @param {Object} args.memo - Calculator answers and quotes to reuse, from {@link createStateMemo}
 * @returns {Promise<Array<Object>|null>}
 */
async function computeRoutes(itemHrid, { gameData, heldCount, current, memo }) {
    const heldSale = bookSale(itemHrid, 0);
    if (!(heldSale > 0)) return [];
    const output = (hrid) => gameData.itemDetailMap?.[hrid];
    // A product somebody would buy is costed before a dearer one nobody would, so the cap cannot drop it
    const anyBacked = (hrid) => CRAFT_LEVELS.some((level) => bookSale(hrid, level) && buyerBacking(hrid, level).backed);
    const recipes = recipesConsuming(itemHrid, gameData)
        .filter((recipe) => {
            const product = output(recipe.itemHrid);
            if (!product?.isTradable) return false;
            // A product with no real quote at any level has nothing to compare; one with no enhancement recipe has +0 only
            return CRAFT_LEVELS.some(
                (level) => (level === 0 || product.enhancementCosts?.length > 0) && bookSale(recipe.itemHrid, level)
            );
        })
        .sort(
            (a, b) =>
                Number(anyBacked(b.itemHrid)) - Number(anyBacked(a.itemHrid)) ||
                (bookSale(b.itemHrid, 0) || 0) - (bookSale(a.itemHrid, 0) || 0)
        )
        .slice(0, MAX_RECIPES);
    if (recipes.length === 0) return [];

    const taxRate = outputTaxRate();
    const goldPerHour = Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0);
    const worstCase = usesWorstCaseRounding(getArtisanMaterialMode(), Infinity);
    const skills = dataManager.getSkills?.() || [];
    const enhanceFor = enhanceQuoter(gameData, memo);

    const routes = [];
    for (let start = 0; start < recipes.length; start += BATCH_SIZE) {
        for (const recipe of recipes.slice(start, start + BATCH_SIZE)) {
            const upgradeItemOwned = recipe.action.upgradeItemHrid === itemHrid;
            const profitKey = `${recipe.actionHrid}|${upgradeItemOwned}`;
            let profit = memo.profits.get(profitKey);
            if (profit === undefined) {
                profit = null;
                let answered = false;
                try {
                    profit = await profitCalculator.calculateProfit(recipe.itemHrid, {
                        actionHrid: recipe.actionHrid,
                        keepSellTax: true,
                        upgradeCraftArtisanMode: worstCase ? ARTISAN_MATERIAL_MODE.WORST_CASE : null,
                        // A held upgrade item is not crafted first: no chain time in the action
                        upgradeItemOwned,
                    });
                    answered = true;
                } catch (error) {
                    console.error(`[CraftInsteadOfSelling] Costing ${recipe.actionHrid} failed:`, error);
                }
                // Superseded while the calculator ran: this answer is for a character or a state no longer on screen
                if (!current()) return null;
                if (answered) memo.profits.set(profitKey, profit);
            }
            if (!profit) continue;
            const level = skills.find((skill) => skill.skillHrid === recipe.skill.skillHrid)?.level ?? 1;
            const requiredLevel = recipe.action.levelRequirement?.level || 1;
            if (
                !canStartAction({
                    requiredLevel,
                    skillLevel: level,
                    teaSkillLevelBonus: Number(profit.teaSkillLevelBonus) || 0,
                    actionLevelBonus: Number(profit.actionLevelBonus) || 0,
                })
            ) {
                continue;
            }
            try {
                routes.push(
                    ...rateCraftRecipe({
                        recipe,
                        profit,
                        heldHrid: itemHrid,
                        heldSale,
                        heldCount,
                        goldPerHour,
                        taxRate,
                        amountOf: (material) =>
                            worstCase && !material.isUpgradeItem && Number(material.baseAmount) > 0
                                ? artisanInputTotal(
                                      material.baseAmount,
                                      Number(profit.artisanBonus) || 0,
                                      1,
                                      ARTISAN_MATERIAL_MODE.WORST_CASE
                                  )
                                : material.amount,
                        saleAt: (lvl) => bookSale(recipe.itemHrid, lvl),
                        realPrice: bookBuyable,
                        backingAt: (lvl) => buyerBacking(recipe.itemHrid, lvl),
                        enhanceAt: (lvl) =>
                            output(recipe.itemHrid)?.enhancementCosts?.length > 0
                                ? enhanceFor(recipe.itemHrid, lvl)
                                : null,
                    })
                );
            } catch (error) {
                console.error(`[CraftInsteadOfSelling] Rating ${recipe.actionHrid} failed:`, error);
            }
        }
        await yieldToEventLoop();
        if (!current()) return null;
    }
    // All of them: the tooltip cuts to the best few when it reads, the dot ranks them per hour
    return routes;
}

/**
 * The key a run would start under now (the live stack, prices and settings), for the check after each await.
 * @param {string} itemHrid
 * @returns {string}
 */
function cacheKeyForNow(itemHrid) {
    const gameData = dataManager.getInitClientData?.();
    const needed = gameData ? maxUnitsNeeded(recipesConsuming(itemHrid, gameData)) : 0;
    return cacheKeyFor(itemHrid, Math.min(heldAtBase(itemHrid), needed));
}

/**
 * Units of an item held at +0 in the inventory.
 * @param {string} itemHrid
 * @returns {number}
 */
function heldAtBase(itemHrid) {
    const pool = buildHeldPool(dataManager.getInventory?.() ?? null);
    return pool?.get(`${itemHrid}:0`) || 0;
}

/**
 * The craft routes that beat selling one unit of a held item, from the cache when known.
 *
 * Nothing is returned for an item the character does not hold at +0 (the comparison is about a unit you
 * hold), for an Iron Cow character, or while the figures are still being worked out ({@link settleCraftRoutes}
 * waits for them).
 *
 * @param {string} itemHrid - The held item
 * @returns {{pending: boolean, routes: Array<Object>}} `pending` when a background run is still working
 */
export function liveCraftRoutes(itemHrid) {
    const found = lookup(itemHrid);
    if (found.cached) return { pending: false, routes: bestCraftRoutes(found.cached) };
    if (found.start) found.start();
    return { pending: Boolean(found.start), routes: [] };
}

/**
 * The finished craft routes for one item: at once when cached, otherwise when the background run is done. A run
 * whose state moved under it (a character swap, a price update, a cleared cache) answers no routes.
 * @param {string} itemHrid - The held item
 * @returns {Promise<Array<Object>>}
 */
export async function settleCraftRoutes(itemHrid) {
    const found = lookup(itemHrid);
    if (found.cached) return bestCraftRoutes(found.cached);
    if (!found.start) return [];
    return bestCraftRoutes((await found.start()) ?? []);
}

/**
 * Look one item up: its cached routes, or a function that starts (or joins) its run.
 * @param {string} itemHrid
 * @returns {{cached?: Array<Object>, start?: () => Promise<Array<Object>|null>}}
 */
function lookup(itemHrid) {
    try {
        if (!config.getSetting(CRAFT_SELLING_SETTING) || isIronCowCharacter()) return { cached: [] };
        const gameData = dataManager.getInitClientData?.();
        if (!gameData) return { cached: [] };
        const heldCount = heldAtBase(itemHrid);
        if (!(heldCount >= 1)) return { cached: [] };
        const recipes = recipesConsuming(itemHrid, gameData);
        if (recipes.length === 0) return { cached: [] };
        const { key, state } = stateKey(itemHrid, Math.min(heldCount, maxUnitsNeeded(recipes)));
        // The price data, character, gear or a setting moved: nothing cached under the old state is read again
        syncState(state);
        if (routeCache.has(key)) return { cached: routeCache.get(key) };
        return {
            start: () => {
                if (!jobs.has(key)) {
                    const startEpoch = epoch;
                    const characterId = dataManager.getCurrentCharacterId?.();
                    let job = null;
                    job = (async () => {
                        try {
                            const routes = await computeRoutes(itemHrid, {
                                gameData,
                                heldCount,
                                current: () =>
                                    startEpoch === epoch &&
                                    dataManager.getCurrentCharacterId?.() === characterId &&
                                    key === cacheKeyForNow(itemHrid),
                                memo: stateMemo,
                            });
                            // Only a run that was never superseded is kept: a void run's figures belong to no key
                            if (routes && startEpoch === epoch) routeCache.set(key, routes);
                            return routes;
                        } catch (error) {
                            console.error('[CraftInsteadOfSelling] Routes failed for', itemHrid, error);
                            return null;
                        } finally {
                            // Only this run's own entry: a clear may have started a newer run under the same key
                            if (jobs.get(key) === job) jobs.delete(key);
                        }
                    })();
                    jobs.set(key, job);
                }
                return jobs.get(key);
            },
        };
    } catch (error) {
        console.error('[CraftInsteadOfSelling] Lookup failed for', itemHrid, error);
        return { cached: [] };
    }
}

// ---- The inventory dot's read ----

/**
 * Whether an item has anything to be rated: a recipe that consumes it, or an enhancement recipe of its own.
 * Cheap (no prices), so an item with neither costs nothing further.
 * @param {string} itemHrid
 * @returns {boolean}
 */
export function hasCraftOrEnhanceRoute(itemHrid) {
    const gameData = dataManager.getInitClientData?.();
    const details = gameData?.itemDetailMap?.[itemHrid];
    if (!details || details.isTradable === false) return false;
    return details.enhancementCosts?.length > 0 || recipesConsuming(itemHrid, gameData).length > 0;
}

/**
 * The stack size as far as it can change a figure: capped at what one craft takes (1 for enhancing alone).
 * @param {string} itemHrid
 * @param {number} held - Units held (+0)
 * @returns {number}
 */
export function craftHeldBucket(itemHrid, held) {
    const gameData = dataManager.getInitClientData?.();
    const needed = gameData ? maxUnitsNeeded(recipesConsuming(itemHrid, gameData)) : 0;
    return Math.min(held, Math.max(1, needed));
}

/**
 * Everything but the item and its stack that a figure depends on, in two parts: `price` moves when only the
 * market's prices did (a fetch, an order book patch), `base` when anything else did (gear, drinks, levels, house,
 * settings, custom prices, the value map, the character).
 * @returns {{base: string, price: string}}
 */
export function craftSellStateParts() {
    return { base: stateKey('', 0, { priceStamp: '', priceVersion: '' }).state, price: craftEnhancePriceStamp() };
}

/**
 * What one pass of the inventory dot reuses between items (see {@link settleCraftDotRoutes}). Its own, so the
 * dot never drops or waits on anything the tooltip holds.
 * @returns {{base: string|null, price: string|null, at: number, memo: Object|null}}
 */
export function openCraftDotPass() {
    return { base: null, price: null, at: 0, memo: null };
}

/**
 * A route's gain per hour of its own time, the gold rate already taken off: comparable with alchemy's
 * `margin * 3600 / secondsPerUnit`, since `margin` is per held unit and the time here is per product.
 * @param {Object} route - From {@link settleCraftDotRoutes}
 * @returns {number|null} Null without a gold rate (nothing is "over" it) or without a clear gain
 */
export function craftRouteGainPerHour(route) {
    if (!(route?.timeCostPerProduct > 0) || !(route.secondsPerProduct > 0)) return null;
    const gain = (route.margin * route.coveredPerProduct * 3600) / route.secondsPerProduct;
    return gain > 0 && Number.isFinite(gain) ? gain : null;
}

/**
 * Rate enhancing one held +0 copy and selling it, per level above +0. The copy is charged at its after-tax
 * sale, the run (protection and drinks included) at real buy prices and its time at the gold rate.
 * @param {string} itemHrid - The held item
 * @param {Object} gameData - The game's `initClientData`
 * @returns {Array<Object>} Routes of `kind: 'enhance'`, shaped as the craft routes are
 */
function heldEnhanceRoutes(itemHrid, gameData, memo) {
    const heldSale = bookSale(itemHrid, 0);
    if (!(heldSale > 0) || !(gameData.itemDetailMap?.[itemHrid]?.enhancementCosts?.length > 0)) return [];
    const enhanceFor = enhanceQuoter(gameData, memo);
    const rate = Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0);
    const routes = [];
    for (const level of CRAFT_LEVELS) {
        if (level === 0) continue;
        const sale = bookSale(itemHrid, level);
        if (!(sale > 0) || !buyerBacking(itemHrid, level).backed) continue;
        const enhance = enhanceFor(itemHrid, level);
        if (!(enhance?.seconds > 0)) continue;
        const rated = evaluateLevel({
            level,
            craftCostPerUnit: heldSale,
            unpricedInputs: [],
            // Nothing is crafted; only `profitPerUnit` is read, and a 0 here would refuse the whole row
            secondsPerUnit: enhance.seconds,
            otherNetPerUnit: 0,
            craftXpPerUnit: null,
            enhance,
            saleAfterTax: sale,
        });
        if (rated.status !== 'ok' || !Number.isFinite(rated.profitPerUnit)) continue;
        const timeCost = (enhance.seconds / 3600) * rate;
        const gain = rated.profitPerUnit - timeCost;
        if (!(gain > 0) || !Number.isFinite(gain)) continue;
        routes.push({
            kind: 'enhance',
            productHrid: itemHrid,
            level,
            margin: gain,
            productSale: sale,
            coveredPerProduct: 1,
            secondsPerProduct: enhance.seconds,
            timeCostPerProduct: timeCost,
        });
    }
    return routes;
}

/**
 * Every route for one held item, for the inventory dot: all the craft routes (not only the tooltip's best few)
 * and the held copy's own enhancement. Works with the tooltip line off. Only routes with real buyers (see
 * {@link buyerBacking}): the others never light a dot.
 *
 * A price move does not void the run, so a busy market cannot keep it from finishing. The pass reuses what it
 * worked out until the state other than prices moves, or prices have moved and it is `gapMs` old; the answer
 * carries the price stamp and start of the pass it rests on, so the caller knows when to ask again.
 *
 * @param {string} itemHrid - The held item
 * @param {ReturnType<typeof openCraftDotPass>} [pass] - Shared by the items of one pass
 * @param {number} [gapMs=0] - How long a pass keeps its figures past a price move
 * @returns {Promise<{routes: Array<Object>, price: string, at: number}|null>} Null when the run was superseded
 *   (character, setup, settings, held stack, cache cleared): the answer is unknown, not "no route". Each route
 *   has `saleSide`, the book side the pricing mode sells at
 */
export async function settleCraftDotRoutes(itemHrid, pass = openCraftDotPass(), gapMs = 0) {
    const startEpoch = epoch;
    const characterId = dataManager.getCurrentCharacterId?.();
    const { base, price } = craftSellStateParts();
    if (!pass.memo || pass.base !== base || (pass.price !== price && Date.now() - pass.at >= gapMs)) {
        Object.assign(pass, { base, price, at: Date.now(), memo: createStateMemo() });
    }
    const { memo, price: usedPrice, at } = pass;
    const bucket = craftHeldBucket(itemHrid, heldAtBase(itemHrid));
    const current = () =>
        startEpoch === epoch &&
        dataManager.getCurrentCharacterId?.() === characterId &&
        craftSellStateParts().base === base &&
        craftHeldBucket(itemHrid, heldAtBase(itemHrid)) === bucket;
    const answer = (routes) => {
        const saleSide = getPricingMode('profit', 'sell');
        const backed = routes.filter((route) => route.backed !== false);
        return { routes: backed.map((route) => ({ ...route, saleSide })), price: usedPrice, at };
    };
    const gameData = dataManager.getInitClientData?.();
    const heldCount = heldAtBase(itemHrid);
    if (!gameData || isIronCowCharacter() || !(heldCount >= 1)) return answer([]);
    let craft = [];
    try {
        const recipes = recipesConsuming(itemHrid, gameData);
        if (recipes.length > 0) {
            // The tooltip's answer for the state on screen is used when it has one; nothing is written back
            const { key } = stateKey(itemHrid, Math.min(heldCount, maxUnitsNeeded(recipes)));
            craft = routeCache.get(key) ?? (await computeRoutes(itemHrid, { gameData, heldCount, current, memo }));
        }
    } catch (error) {
        console.error('[CraftInsteadOfSelling] Routes failed for', itemHrid, error);
    }
    if (craft === null || !current()) return null;
    try {
        return answer([...craft, ...heldEnhanceRoutes(itemHrid, gameData, memo)]);
    } catch (error) {
        console.error('[CraftInsteadOfSelling] Held enhancement failed for', itemHrid, error);
        return answer(craft);
    }
}
