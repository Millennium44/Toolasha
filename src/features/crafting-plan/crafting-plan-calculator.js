/**
 * Crafting Plan Calculator
 * Computes the optimal buy-vs-craft plan for a target item by recursively
 * comparing market price against crafting cost at each material tier.
 */

import dataManager from '../../core/data-manager.js';
import marketPriceStore from '../market/mooket/market-price-store.js';
import { getItemPrice, getItemPrices, isPriceEstimated } from '../../utils/market-data.js';
import { expandCrafts, isProcessingAction } from '../../utils/acquisition-route.js';
import { getShopCoinCost } from '../../utils/game-lookups.js';
import { findProducingAction } from '../../utils/production-index.js';
import { artisanBonusFor } from '../../utils/artisan-bonus.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { calculateEfficiencyMultiplier, gourmetBonusFor } from '../../utils/efficiency.js';
import { actionStartEligibility } from '../../utils/craft-start-eligibility.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { drinkOutcomes } from '../../utils/talisman-bonuses.js';
import { INVENTORY_LOCATION } from '../../utils/inventory-reservations.js';
import { artisanInputTotal, getArtisanMaterialMode, usesWorstCaseRounding } from '../../utils/artisan-material-mode.js';
import { calculateQueuedMaterialsForAction } from '../../utils/material-calculator.js';

const MAX_DEPTH = 15;

/**
 * Default "how many are listed at the best ask" lookup, read from mooket's
 * pooled order-book cache at enhancement level 0 (recipe materials are always
 * plain items). Returns the synchronously-cached askQty, or null when mooket
 * has no sighting for the item (store not loaded, mooket disabled, or the item
 * was never seen in an order book).
 *
 * Only order-book sightings carry a size; the periodic marketplace.json
 * snapshot stores askQty 0. A returned 0 therefore means "no depth known", not
 * "zero listed", which is why {@link isThinForLeg} requires a strictly positive
 * askQty before it will act — the feature never force-crafts on absent data.
 *
 * @param {string} itemHrid - Item
 * @returns {number|null} Units resting at the best ask, or null when unknown
 */
function defaultGetAskQty(itemHrid) {
    try {
        const entry = marketPriceStore.get(itemHrid, 0);
        return entry && typeof entry.askQty === 'number' ? entry.askQty : null;
    } catch {
        return null;
    }
}

/**
 * Whether a buy leg is "thin": mooket positively reports fewer units resting at
 * the best ask than this leg needs.
 *
 * The signal is top-of-book only — the units at the single best ask price, not
 * summed depth, because mooket does not carry deeper levels. That is exactly the
 * reported failure (the plan buys an intermediate priced off a lone unit), and
 * summing depth is neither possible here nor what the complaint is about.
 *
 * Requires askQty > 0: a null (no sighting) or 0 (snapshot-only, depth unknown)
 * reading is not a positive "too few are listed" signal, so the buy stands.
 *
 * @param {string} itemHrid - Item the leg would buy
 * @param {number} quantity - Units this leg needs
 * @param {Function} getAskQty - (itemHrid) => number|null
 * @returns {boolean}
 */
function isThinForLeg(itemHrid, quantity, getAskQty) {
    const askQty = getAskQty(itemHrid);
    return typeof askQty === 'number' && askQty > 0 && askQty < quantity;
}

/**
 * Find the production action that creates a given item.
 * @param {string} itemHrid
 * @returns {{ actionHrid: string, action: Object, outputCount: number } | null}
 */
function findProductionAction(itemHrid) {
    const producer = findProducingAction(itemHrid);
    if (!producer) return null;
    return { actionHrid: producer.actionHrid, action: producer.action, outputCount: producer.output.count || 1 };
}

/**
 * Get artisan tea material reduction bonus for an action type.
 *
 * Exported so other consumers of a recipe's inputs — `craft-arbitrage-adapter.js`
 * in particular — apply the exact same reduction to the exact same inputs as the
 * plan itself does, rather than reporting the printed (undiscounted) counts next
 * to a cost that already assumes the discount.
 *
 * @param {string} actionType - e.g. '/action_types/brewing'
 * @returns {number} Reduction as decimal (e.g. 0.112 for 11.2%)
 */
export function getArtisanBonus(actionType, variant = 'current', outcome) {
    if (variant.includes('no-artisan')) return 0;
    try {
        const gameData = dataManager.getInitClientData();
        const itemDetailMap = gameData?.itemDetailMap || {};
        // resolveActionContext drops a drink that is slotted but out of stock and no
        // longer buffed, matching the Missing Materials panel — a raw slot/equipment
        // read kept crediting the discount after the tea was gone.
        const { equipment, drinks: activeDrinks } = resolveActionContext(actionType);
        // Invigoration (talisman): the reduction is the weighted mix of its two outcomes
        return artisanBonusFor({ equipment, drinks: activeDrinks, itemDetailMap, actionType, outcome });
    } catch {
        return 0;
    }
}

/**
 * The chance of a free extra copy (Gourmet) a craft of this type has with the skill's own setup now, the same figure
 * the profit calculator uses. It lowers what an item costs on average and never what a plan buys or crafts: the
 * extra copy is luck, so every quantity stays the guaranteed one.
 *
 * @param {string} actionType - e.g. '/action_types/brewing'
 * @returns {number} Extra copies per item made (0.12 for 12%), 0 when none or unreadable
 */
export function getGourmetBonus(actionType, outcome) {
    try {
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
        const { equipment, drinks } = resolveActionContext(actionType);
        const bonus = gourmetBonusFor({ actionType, equipment, drinks, itemDetailMap, outcome });
        return bonus > 0 ? bonus : 0;
    } catch {
        return 0;
    }
}

/**
 * What to multiply a step's `actionTime / efficiency / (1 + Gourmet)` time by when Invigoration is worn. That time
 * divides by the averaged efficiency and the averaged Gourmet separately, but each outcome has its own pair, and the
 * items an hour makes average their product.
 *
 * @param {Object} action - Action detail
 * @param {Object} statsOptions - What the caller gave `calculateActionStats` for this action
 * @returns {number} 1 without Invigoration, or when the figures cannot be read
 */
export function invigorationTimeFactor(action, statsOptions) {
    const outcomes = drinkOutcomes(statsOptions.equipment, action.type);
    if (outcomes.length < 2) return 1;
    const context = resolveActionContext(action.type);
    const craftsPerSecond = (stats, gourmetBonus) =>
        (calculateEfficiencyMultiplier(stats?.totalEfficiency) * (1 + gourmetBonus)) / stats?.actionTime;
    const averaged = craftsPerSecond(calculateActionStats(action, statsOptions), getGourmetBonus(action.type));
    const weighted = outcomes.reduce((sum, { outcome, weight }) => {
        const stats = calculateActionStats(action, {
            ...statsOptions,
            actionContext: { ...context, drinkOutcome: outcome },
        });
        return sum + weight * craftsPerSecond(stats, getGourmetBonus(action.type, outcome));
    }, 0);
    const factor = averaged / weighted;
    return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

/**
 * The Gourmet fields a plan node carries: its own step's chance, and whether the craft cost it shows counts Gourmet
 * anywhere in its chosen steps. Left off a node Gourmet does not touch.
 * @param {number} gourmetBonus
 * @param {boolean} gourmetCounted
 * @returns {{gourmetBonus?: number, gourmetCounted?: true}}
 */
function gourmetFields(gourmetBonus, gourmetCounted) {
    return {
        ...(gourmetBonus > 0 ? { gourmetBonus } : {}),
        ...(gourmetCounted ? { gourmetCounted: true } : {}),
    };
}

/**
 * What buying one costs: the market's price or an NPC shop's, whichever is lower.
 * @param {string} itemHrid
 * @param {string} mode - Pricing mode. Only a raw price type is passed on: profit-context modes like 'hybrid' are
 *   resolved by getItemPrice via context and side instead
 * @returns {number|null} Null when nothing prices it
 */
function buyPriceOf(itemHrid, mode) {
    let buyPrice = null;
    if (dataManager.getItemDetails(itemHrid)?.isTradable) {
        const rawMode = mode === 'ask' || mode === 'bid' || mode === 'average' ? mode : undefined;
        const marketPrice = getItemPrice(itemHrid, { mode: rawMode, context: 'profit', side: 'buy' });
        if (marketPrice !== null && marketPrice > 0) buyPrice = marketPrice;
    }
    const shopCost = getShopCoinCost(itemHrid);
    return shopCost > 0 && (buyPrice === null || shopCost < buyPrice) ? shopCost : buyPrice;
}

/**
 * The player's time one craft takes, with their speed and efficiency.
 * @param {string} actionHrid
 * @returns {number} 0 when the stats could not be read: the craft is then judged on its coins
 */
function secondsPerCraft(actionHrid) {
    const gameData = dataManager.getInitClientData();
    const actionDetails = gameData?.actionDetailMap?.[actionHrid];
    if (!actionDetails) return 0;
    const stats = calculateActionStats(actionDetails, {
        skills: dataManager.getSkills(),
        equipment: resolveActionContext(actionDetails.type).equipment,
        itemDetailMap: gameData.itemDetailMap,
        includeCommunityBuff: true,
    });
    return stats ? stats.actionTime / calculateEfficiencyMultiplier(stats.totalEfficiency) : 0;
}

/**
 * What a node costs in coins alone, when its costs also charge the player's time. Left off a plan that charges none.
 * @param {number} timeCostPerHour
 * @param {number} unitCoins - Coins for one
 * @param {number} quantity
 * @returns {{unitCoins?: number, totalCoins?: number}}
 */
function coinFields(timeCostPerHour, unitCoins, quantity) {
    return timeCostPerHour > 0 ? { unitCoins, totalCoins: unitCoins * quantity } : {};
}

/**
 * Units of one recipe input a memoised craft node of `quantity` needs.
 *
 * The template's `qtyPerUnit` is the average reduced count, which is what the cost
 * and expected-value rounding want. Worst-case rounding bills every craft its
 * rounded-up count instead, so it has to be sized over whole crafts from the
 * printed count and the reduction the template was built with. Upgrade-item
 * templates carry no `countPerAction` and are never reduced.
 *
 * Either way the parent is made in whole crafts: 5 of a 2-per-craft item is 3
 * crafts, and its inputs are three crafts' worth, not two and a half.
 *
 * @param {{qtyPerUnit: number, countPerAction?: number, artisanBonus?: number}} template - A childrenTemplate entry
 * @param {number} quantity - Units of the parent this node produces
 * @param {number} outputCount - Units of the parent one craft yields
 * @returns {number} Units of the input
 */
/** The materials with no price that make a child's cost unknown (none when it is priced) */
function unpricedNames(childPlan) {
    if (Number.isFinite(childPlan.unitCost)) return [];
    return childPlan.unpriced || [childPlan.itemName];
}

/**
 * The reduction a run of `actions` crafts is billed with. Expected-value rounding takes the mix over Invigoration's
 * outcomes (exact); worst-case rounding (hybrid under its threshold included) rounds every craft up, and a craft
 * without a proc needs the most, so it takes the no-proc outcome: the mix would under-buy.
 */
function billedBonus(bonus, noProcBonus, artisanMode, actions) {
    return usesWorstCaseRounding(artisanMode, actions) && noProcBonus !== undefined ? noProcBonus : bonus;
}

function memoChildQuantity(template, quantity, outputCount) {
    const actions = Math.ceil(quantity / outputCount);
    const perAction = template.qtyPerUnit * outputCount;
    if (template.countPerAction === undefined) return perAction * actions;
    const artisanMode = getArtisanMaterialMode();
    if (!usesWorstCaseRounding(artisanMode, actions)) return perAction * actions;
    return artisanInputTotal(
        template.countPerAction,
        billedBonus(template.artisanBonus, template.noProcBonus, artisanMode, actions),
        actions,
        artisanMode
    );
}

/**
 * Compute the optimal crafting plan for an item.
 * At each node, decides whether buying from market or crafting is cheaper.
 *
 * Costs are averages: Gourmet's free copies lower `craftCost`, `unitCost` and `totalCost` (`totalCost` is the average
 * cost of `quantity` items). Quantities (`quantity`, `actionsNeeded`, every child's) are what is needed when no free
 * copy comes, so buying the plan's list never leaves the player short.
 *
 * With `timeCostPerHour` every cost includes the time of the crafts under it, since that is what decides between
 * buying and crafting. `unitCoins` and `totalCoins` are then the same plan's coins without it.
 *
 * @param {string} itemHrid - Target item
 * @param {number} quantity - How many needed
 * @param {string} [mode='ask'] - Pricing mode for market lookups
 * @param {Set} [visited] - Circular dependency guard
 * @param {Map} [memo] - Memoization cache (unit cost per itemHrid)
 * @param {number} [depth=0] - Current recursion depth
 * @param {number} [maxDepth=MAX_DEPTH] - Maximum recursion depth (1 = buy all sub-materials)
 * @param {boolean} [buyRawOnly=false] - When true, always craft items that have a recipe; only buy uncraftable items
 * @param {boolean} [forceRootCraft=false] - When true, forces the root item (depth 0) to be crafted
 * @param {number} [timeCostPerHour=0] - Gold value per hour of player time (0 = disabled)
 * @param {boolean} [skipProcessing=false] - When true, forces buy for processing actions (single input, no upgrade)
 * @param {boolean} [thinMarket=false] - When true, a leg the plan would buy is re-routed to craft when mooket
 *   positively reports fewer units at the best ask than the leg needs, provided the item is craftable and crafting
 *   it is permitted by the other modes. Acts only on a positive signal; falls through to the buy when mooket has no
 *   depth for the item.
 * @param {Function} [getAskQty=defaultGetAskQty] - (itemHrid) => number|null; best-ask size lookup, injectable for tests
 * @param {string} [variant='current'] - Explicit material-cost scenario; no-artisan removes the discount at every tier
 * @param {boolean} [respectEligibility=false] - Buy known-blocked crafts instead; valuations leave this off
 * @returns {CraftingPlanNode}
 */
export function computeBestCraftingPlan(
    itemHrid,
    quantity = 1,
    mode = 'ask',
    visited = new Set(),
    memo = new Map(),
    depth = 0,
    maxDepth = MAX_DEPTH,
    buyRawOnly = false,
    forceRootCraft = false,
    timeCostPerHour = 0,
    skipProcessing = false,
    thinMarket = false,
    getAskQty = defaultGetAskQty,
    variant = 'current',
    respectEligibility = false
) {
    // Keep executable scenarios and no-Artisan alternatives out of valuation memo entries.
    const memoKey =
        variant === 'current' && !respectEligibility ? itemHrid : `${variant}:${respectEligibility}:${itemHrid}`;
    const itemDetails = dataManager.getItemDetails(itemHrid);
    const itemName = itemDetails?.name || itemHrid.split('/').pop();
    const buyPrice = buyPriceOf(itemHrid, mode);

    // Coins always cost 1 each
    if (itemHrid === '/items/coin') {
        return {
            itemHrid,
            itemName: 'Coin',
            quantity,
            strategy: 'buy',
            unitCost: 1,
            totalCost: quantity,
            buyPrice: 1,
            craftCost: null,
            actionHrid: null,
            actionsNeeded: 0,
            children: [],
        };
    }

    // Circular dependency or depth limit — must buy. Checked BEFORE the memo:
    // the memo path re-expands a cached craft's children through this same
    // function, and that re-expansion carries neither node in `visited` — two
    // recipes memoised as 'craft' that consume each other would otherwise
    // reconstruct one another forever (depth grows but was never re-checked
    // after a memo hit).
    if (visited.has(itemHrid) || depth >= maxDepth) {
        return {
            itemHrid,
            itemName,
            quantity,
            strategy: 'buy',
            unitCost: buyPrice ?? Infinity,
            totalCost: (buyPrice ?? Infinity) * quantity,
            buyPrice,
            craftCost: null,
            actionHrid: null,
            actionsNeeded: 0,
            children: [],
        };
    }

    // Check memo for previously computed unit cost.
    // The memo holds the NORMAL, quantity-independent decision. A thin-market
    // reroute is per-leg (it depends on THIS leg's quantity), so a cached 'buy'
    // for a craftable item (craftCost !== null) must be re-evaluated against
    // this leg's need rather than served blindly: when it is thin here, fall
    // through to a full recompute so the leg is crafted. A cached 'craft' is
    // already the more-available path and is reused as-is.
    const memoThinReroute =
        memo.has(memoKey) &&
        thinMarket &&
        memo.get(memoKey).strategy === 'buy' &&
        memo.get(memoKey).craftCost !== null &&
        isThinForLeg(itemHrid, quantity, getAskQty);
    if (memo.has(memoKey) && !memoThinReroute) {
        const cachedUnitCost = memo.get(memoKey);
        return {
            itemHrid,
            itemName,
            quantity,
            strategy: cachedUnitCost.strategy,
            unitCost: cachedUnitCost.unitCost,
            totalCost: cachedUnitCost.unitCost * quantity,
            ...coinFields(timeCostPerHour, cachedUnitCost.unitCoins ?? cachedUnitCost.unitCost, quantity),
            buyPrice,
            craftCost: cachedUnitCost.craftCost,
            ...(cachedUnitCost.unpriced ? { unpriced: cachedUnitCost.unpriced } : {}),
            actionHrid: cachedUnitCost.actionHrid,
            actionsNeeded:
                cachedUnitCost.strategy === 'craft' ? Math.ceil(quantity / (cachedUnitCost.outputCount || 1)) : 0,
            // Units one action yields. `collectMissingMaterials` needs it to size
            // the remainder left after an owned intermediate is credited:
            // `actionsNeeded / quantity` is only an upper bound on `1 / outputCount`
            // whenever the quantity is not a whole number of actions.
            outputCount: cachedUnitCost.outputCount || 1,
            ...gourmetFields(cachedUnitCost.gourmetBonus, cachedUnitCost.gourmetCounted),
            children:
                cachedUnitCost.strategy === 'craft'
                    ? cachedUnitCost.childrenTemplate.map((c) => ({
                          ...computeBestCraftingPlan(
                              c.itemHrid,
                              memoChildQuantity(c, quantity, cachedUnitCost.outputCount || 1),
                              mode,
                              visited,
                              memo,
                              depth + 1,
                              maxDepth,
                              buyRawOnly,
                              forceRootCraft,
                              timeCostPerHour,
                              skipProcessing,
                              thinMarket,
                              getAskQty,
                              variant,
                              respectEligibility
                          ),
                          // Lets collectMissingMaterials re-derive an owned-intermediate
                          // remainder's exact input count under the artisan mode's own
                          // rounding instead of linearly scaling an already-rounded total.
                          ...(c.countPerAction !== undefined
                              ? {
                                    craftInputMeta: {
                                        countPerAction: c.countPerAction,
                                        artisanBonus: c.artisanBonus,
                                        noProcBonus: c.noProcBonus,
                                    },
                                }
                              : { isUpgradeItem: true }),
                      }))
                    : [],
        };
    }

    // Find production action
    const production = findProductionAction(itemHrid);
    if (!production) {
        // No recipe — must buy. Use Infinity like the other buy-only paths so an
        // unpriceable item propagates as "unknown cost" instead of a free material.
        const unitCost = buyPrice ?? Infinity;
        memo.set(memoKey, {
            strategy: 'buy',
            unitCost,
            craftCost: null,
            actionHrid: null,
            outputCount: 1,
            childrenTemplate: [],
        });
        return {
            itemHrid,
            itemName,
            quantity,
            strategy: 'buy',
            unitCost,
            totalCost: unitCost * quantity,
            buyPrice,
            craftCost: null,
            actionHrid: null,
            actionsNeeded: 0,
            children: [],
        };
    }

    // Skip processing actions if flag is set
    // Processing = material conversion actions (milk → cheese, fiber → fabric, log → lumber)
    // Identified by category ending in /material or /lumber (vs equipment crafting like /feet, /crossbow)
    if (skipProcessing && isProcessingAction(production.action)) {
        const unitCost = buyPrice ?? Infinity;
        memo.set(memoKey, {
            strategy: 'buy',
            unitCost,
            craftCost: null,
            actionHrid: null,
            outputCount: 1,
            childrenTemplate: [],
        });
        return {
            itemHrid,
            itemName,
            quantity,
            strategy: 'buy',
            unitCost,
            totalCost: unitCost * quantity,
            buyPrice,
            craftCost: null,
            actionHrid: null,
            actionsNeeded: 0,
            children: [],
        };
        // No-processing is an explicit directive to buy this material, so a thin
        // market cannot re-route it — crafting it is exactly what the user
        // forbade. The buy stands: physical availability is a constraint, not a
        // licence to override a mode the user selected. (No thin flag here — the
        // memo reconstructs this leg elsewhere in the tree without it, so a flag
        // set only on the first sighting would be inconsistent.)
    }

    // Recurse into crafting
    visited.add(itemHrid);
    const { actionHrid, action, outputCount } = production;
    const artisanBonus = getArtisanBonus(action.type, variant);
    const noProcBonus = getArtisanBonus(action.type, variant, 'normal');
    const artisanMode = getArtisanMaterialMode();
    const actionsForOne = 1 / outputCount; // actions per 1 output item

    let craftCostPerUnit = 0;
    let craftCoinsPerUnit = 0;
    const gourmetBonus = getGourmetBonus(action.type);
    let gourmetCounted = gourmetBonus > 0;
    const unpricedMaterials = new Set();
    // { itemHrid, qtyPerUnit, countPerAction?, artisanBonus? } for memo reconstruction
    const childrenTemplate = [];

    // Input items (affected by artisan bonus)
    if (action.inputItems) {
        for (const input of action.inputItems) {
            const inputCountPerAction = input.count || 1;
            const reducedCount = inputCountPerAction * (1 - artisanBonus);
            // The average reduced count prices the craft; the quantity bought follows the rounding mode
            const qtyPerUnit = reducedCount * actionsForOne;

            const craftsForQty = Math.ceil(quantity / outputCount);
            const inputQty = artisanInputTotal(
                inputCountPerAction,
                billedBonus(artisanBonus, noProcBonus, artisanMode, craftsForQty),
                craftsForQty,
                artisanMode
            );
            const childPlan = computeBestCraftingPlan(
                input.itemHrid,
                inputQty,
                mode,
                visited,
                memo,
                depth + 1,
                maxDepth,
                buyRawOnly,
                forceRootCraft,
                timeCostPerHour,
                skipProcessing,
                thinMarket,
                getAskQty,
                variant,
                respectEligibility
            );

            craftCostPerUnit += childPlan.unitCost * qtyPerUnit;
            craftCoinsPerUnit += (childPlan.unitCoins ?? childPlan.unitCost) * qtyPerUnit;
            for (const name of unpricedNames(childPlan)) unpricedMaterials.add(name);
            if (childPlan.strategy === 'craft' && childPlan.gourmetCounted) gourmetCounted = true;
            childrenTemplate.push({
                itemHrid: input.itemHrid,
                qtyPerUnit,
                countPerAction: inputCountPerAction,
                artisanBonus,
                noProcBonus,
            });
        }
    }

    // Upgrade item (NOT affected by artisan bonus)
    if (action.upgradeItemHrid) {
        const qtyPerUnit = actionsForOne; // 1 upgrade per action
        const upgradeQty = Math.ceil(quantity / outputCount);
        const upgradePlan = computeBestCraftingPlan(
            action.upgradeItemHrid,
            upgradeQty,
            mode,
            visited,
            memo,
            depth + 1,
            maxDepth,
            buyRawOnly,
            forceRootCraft,
            timeCostPerHour,
            skipProcessing,
            thinMarket,
            getAskQty,
            variant,
            respectEligibility
        );

        craftCostPerUnit += upgradePlan.unitCost * qtyPerUnit;
        craftCoinsPerUnit += (upgradePlan.unitCoins ?? upgradePlan.unitCost) * qtyPerUnit;
        for (const name of unpricedNames(upgradePlan)) unpricedMaterials.add(name);
        if (upgradePlan.strategy === 'craft' && upgradePlan.gourmetCounted) gourmetCounted = true;
        childrenTemplate.push({ itemHrid: action.upgradeItemHrid, qtyPerUnit });
    }

    visited.delete(itemHrid);

    // Add time cost to craft cost if enabled
    if (timeCostPerHour > 0) {
        craftCostPerUnit += secondsPerCraft(actionHrid) * actionsForOne * (timeCostPerHour / 3600);
    }

    // Gourmet's free copies come out of the same materials and time, so they share the cost (the profit calculator's
    // rule). Only the cost: childrenTemplate and every quantity below stay sized for a craft without a free copy.
    craftCostPerUnit /= 1 + gourmetBonus;
    craftCoinsPerUnit /= 1 + gourmetBonus;

    // Buy vs craft decision
    // When buyRawOnly is true, always craft (we only reach here if a recipe exists)
    // When forceRootCraft is true and depth === 0, always craft the root item
    const blocked = respectEligibility && actionStartEligibility(action, variant).status === 'blocked';
    const normalShouldBuy =
        blocked ||
        (!buyRawOnly && !(forceRootCraft && depth === 0) && buyPrice !== null && buyPrice <= craftCostPerUnit);

    // Thin-market re-route. Reaching this decision at all means crafting THIS
    // item is permitted: buyRawOnly and forceRootCraft@0 make normalShouldBuy
    // false (so they never leave a buy to re-route), and no-processing on a
    // processing action returned above — so a permitted buy that lands here can
    // always be crafted instead. When the setting is on and mooket positively
    // says fewer units rest at the best ask than this leg needs, craft it.
    // The recursion above already built craftCostPerUnit through the same
    // depth/visited-guarded path, so a re-route cannot loop and terminates at
    // raw materials; the re-routed leg is costed at that craft cost, not the
    // unachievable buy price.
    const thinReroute = !blocked && normalShouldBuy && thinMarket && isThinForLeg(itemHrid, quantity, getAskQty);
    const shouldBuy = normalShouldBuy && !thinReroute;
    const strategy = shouldBuy ? 'buy' : 'craft';
    const unitCost = shouldBuy ? (buyPrice ?? Infinity) : craftCostPerUnit;
    const unpriced = unpricedMaterials.size > 0 ? { unpriced: [...unpricedMaterials] } : {};

    // Cache the NORMAL (quantity-independent) decision, never the thin re-route:
    // the re-route depends on this leg's quantity, so caching it would force the
    // same craft (or the same buy) onto another leg with a different need. Each
    // leg re-applies the thin check itself, on the memo path above and here.
    memo.set(memoKey, {
        strategy: normalShouldBuy ? 'buy' : 'craft',
        unitCost: normalShouldBuy ? (buyPrice ?? Infinity) : craftCostPerUnit,
        unitCoins: normalShouldBuy ? (buyPrice ?? Infinity) : craftCoinsPerUnit,
        craftCost: craftCostPerUnit,
        ...unpriced,
        actionHrid: normalShouldBuy ? null : actionHrid,
        outputCount,
        gourmetBonus,
        gourmetCounted,
        childrenTemplate: normalShouldBuy ? [] : childrenTemplate,
    });

    // Build children for the actual quantities
    let children = [];
    if (!shouldBuy) {
        const actionsNeeded = Math.ceil(quantity / outputCount);
        children = [];
        if (action.inputItems) {
            for (const input of action.inputItems) {
                const inputCountPerAction = input.count || 1;
                const inputQty = artisanInputTotal(
                    inputCountPerAction,
                    billedBonus(artisanBonus, noProcBonus, artisanMode, actionsNeeded),
                    actionsNeeded,
                    artisanMode
                );
                children.push({
                    ...computeBestCraftingPlan(
                        input.itemHrid,
                        inputQty,
                        mode,
                        visited,
                        memo,
                        depth + 1,
                        maxDepth,
                        buyRawOnly,
                        forceRootCraft,
                        timeCostPerHour,
                        skipProcessing,
                        thinMarket,
                        getAskQty,
                        variant,
                        respectEligibility
                    ),
                    // Lets collectMissingMaterials re-derive an owned-intermediate
                    // remainder's exact input count under the artisan mode's own
                    // rounding instead of linearly scaling an already-rounded total.
                    craftInputMeta: { countPerAction: inputCountPerAction, artisanBonus, noProcBonus },
                });
            }
        }
        if (action.upgradeItemHrid) {
            children.push({
                ...computeBestCraftingPlan(
                    action.upgradeItemHrid,
                    actionsNeeded,
                    mode,
                    visited,
                    memo,
                    depth + 1,
                    maxDepth,
                    buyRawOnly,
                    forceRootCraft,
                    timeCostPerHour,
                    skipProcessing,
                    thinMarket,
                    getAskQty,
                    variant,
                    respectEligibility
                ),
                isUpgradeItem: true,
            });
        }
    }

    return {
        itemHrid,
        itemName,
        quantity,
        strategy,
        unitCost,
        totalCost: unitCost * quantity,
        ...coinFields(timeCostPerHour, shouldBuy ? unitCost : craftCoinsPerUnit, quantity),
        buyPrice,
        craftCost: craftCostPerUnit,
        ...unpriced,
        actionHrid: strategy === 'craft' ? actionHrid : null,
        actionsNeeded: strategy === 'craft' ? Math.ceil(quantity / outputCount) : 0,
        // See the memo branch: the remainder left after an owned intermediate is
        // credited has to be sized against the real per-action yield.
        outputCount,
        ...gourmetFields(gourmetBonus, gourmetCounted),
        children,
        // Optional marker: this leg would have been bought on price, but was
        // crafted because the cheap ask cannot supply the quantity. Renders as an
        // ordinary craft node otherwise — the display already keys off strategy.
        ...(thinReroute ? { thinMarketRerouted: true } : {}),
    };
}

/** Two totals this close, in coins, are one: the same purchases added up in another order */
const SAME_TOTAL = 1e-3;

/**
 * The materials of one craft, each bought or crafted as is cheaper for a shopping list that asks for them.
 *
 * Unlike {@link computeBestCraftingPlan} the choice is made on that list: whole crafts and whole units, and what is
 * in the bag costs nothing on either side, so buying what a plan asks for never makes the next look drop that plan.
 * The costs answered are the chosen plan's whole coins, held or not, without the time that helped choose it.
 *
 * Each item is made one way for all of them. Starting from everything crafted, an item is bought when that leaves no
 * more to pay, its own parts having been decided first.
 *
 * @param {Array<[string, number]>} roots - The materials and the whole units of each, in the recipe's order
 * @param {Object} [options]
 * @param {string} [options.mode='hybrid'] - Pricing mode
 * @param {number} [options.timeCostPerHour=0] - The player's gold rate
 * @param {string} [options.variant='current'] - As for the planner
 * @param {boolean} [options.respectEligibility=true] - Buy what the player cannot craft
 * @param {boolean} [options.craftOnly=false] - Nothing can be bought (Iron Cow): craft whatever can be started
 * @param {boolean} [options.accountForQueue=false] - What the queue will use is not free, as on the list, except what
 *   the plan's own crafts use of it: queueing them is following the plan
 * @param {string|null} [options.baseOf=null] - The craft the last root is the base of; null when it is a material
 * @param {string} [options.craftDepth='cheapest'] - `noProcessing` buys what a processing action makes, `lastOnly`
 *   buys every material and base; either still crafts what cannot be bought. Ignored with `craftOnly`
 * @returns {Array<CraftingPlanNode>} One per root, in the same order
 */
export function planListCrafts(
    roots,
    {
        mode = 'hybrid',
        timeCostPerHour = 0,
        variant = 'current',
        respectEligibility = true,
        craftOnly = false,
        accountForQueue = false,
        baseOf = null,
        craftDepth = 'cheapest',
    } = {}
) {
    const once = (read) => {
        const kept = new Map();
        return (key) => {
            if (!kept.has(key)) kept.set(key, read(key));
            return kept.get(key);
        };
    };
    const priceOf = once((itemHrid) => buyPriceOf(itemHrid, mode));
    const timeOf = once((actionHrid) =>
        timeCostPerHour > 0 ? secondsPerCraft(actionHrid) * (timeCostPerHour / 3600) : 0
    );
    const makerOf = once((itemHrid) => {
        const made = findProductionAction(itemHrid);
        if (!made || (respectEligibility && actionStartEligibility(made.action, variant).status === 'blocked'))
            return null;
        return { ...made, perCraft: made.outputCount };
    });
    // Nobody sells it, so its price is an estimate and not an offer to buy at. Only what can be started is crafted for it
    const unsold = once((itemHrid) => {
        if (actionStartEligibility(makerOf(itemHrid).action, variant).status === 'blocked') return false;
        if (craftOnly) return true;
        if (getShopCoinCost(itemHrid) > 0 || !isPriceEstimated(itemHrid, { context: 'profit', side: 'buy' }))
            return false;
        // Buying at the bid, a missing bid is an estimate too, beside copies that are for sale
        const book = getItemPrices(itemHrid, 0);
        return !(book?.ask > 0) || Boolean(book.askEstimated);
    });
    // What the player said to buy. Something nobody sells, or nothing trades, is still crafted
    const toBuy = (itemHrid, { action }) =>
        !craftOnly &&
        (craftDepth === 'lastOnly' || (craftDepth === 'noProcessing' && isProcessingAction(action))) &&
        !unsold(itemHrid) &&
        !(priceOf(itemHrid) === null && !dataManager.getItemDetails(itemHrid)?.isTradable);
    const artisanMode = getArtisanMaterialMode();
    const bonusOf = once((type) => [getArtisanBonus(type, variant), getArtisanBonus(type, variant, 'normal')]);
    const expand = (crafted, stockOf) =>
        expandCrafts(roots, {
            craftOf: (itemHrid) => (crafted.has(itemHrid) ? makerOf(itemHrid) : null),
            inputsOf: ({ action }, actions) => {
                const bonus = billedBonus(...bonusOf(action.type), artisanMode, actions);
                return (action.inputItems || []).map((input) => [
                    input.itemHrid,
                    artisanInputTotal(input.count || 1, bonus, actions, artisanMode),
                ]);
            },
            stockOf,
        });

    // Everything that can be crafted on the way, each after its own parts
    const craftable = new Set();
    const collect = (itemHrid, making) => {
        const made = making.includes(itemHrid) || craftable.has(itemHrid) ? null : makerOf(itemHrid);
        if (!made || toBuy(itemHrid, made)) return;
        const parts = [...(made.action.inputItems || []).map((input) => input.itemHrid), made.action.upgradeItemHrid];
        for (const part of parts) if (part) collect(part, [...making, itemHrid]);
        craftable.add(itemHrid);
    };
    for (const [itemHrid] of roots) collect(itemHrid, []);

    // What is left to pay: first the materials nothing prices, then the craftable ones nobody sells, then the money
    const leftToPay = (crafted, stockFor) => {
        const stockOf = stockFor(crafted);
        const { bought, coins, steps } = expand(crafted, stockOf);
        const left = [0, 0, coins];
        for (const [itemHrid, units] of bought) {
            const short = units - stockOf(itemHrid);
            if (!(short > 0)) continue;
            const price = priceOf(itemHrid);
            if (!(price > 0)) left[0]++;
            else left[2] += short * price;
            if (craftable.has(itemHrid) && unsold(itemHrid)) left[1]++;
        }
        for (const { itemHrid, actions } of steps) left[2] += actions * timeOf(makerOf(itemHrid).actionHrid);
        return left;
    };
    const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || (Math.abs(a[2] - b[2]) <= SAME_TOTAL ? 0 : a[2] - b[2]);
    const choose = (stockFor, buyOnTie) => {
        const crafted = new Set(craftable);
        let left = leftToPay(crafted, stockFor);
        // Again while it helps: whole crafts can make one item's choice depend on another's made after it
        for (let pass = 0, changed = true; changed && pass <= craftable.size; pass++) {
            changed = false;
            for (const itemHrid of craftable) {
                const wasCrafted = crafted.has(itemHrid);
                if (wasCrafted) crafted.delete(itemHrid);
                else crafted.add(itemHrid);
                const other = leftToPay(crafted, stockFor);
                const order = compare(other, left);
                if (order < 0 || (order === 0 && wasCrafted === buyOnTie(itemHrid))) {
                    left = other;
                    changed ||= order < 0;
                } else if (wasCrafted) crafted.add(itemHrid);
                else crafted.delete(itemHrid);
            }
        }
        return crafted;
    };

    const held = new Map();
    for (const row of dataManager.getInventory?.() || []) {
        if (row.enhancementLevel > 0 || (row.itemLocationHrid && row.itemLocationHrid !== INVENTORY_LOCATION)) continue;
        held.set(row.itemHrid, (held.get(row.itemHrid) || 0) + (row.count || 0));
    }
    // Held in full an item costs nothing either way: it then stays what it is with an empty bag
    const none = () => 0;
    const fromScratch = choose(
        () => none,
        () => true
    );
    const useful = [...expand(craftable, none).bought.keys(), ...craftable].filter(
        (itemHrid) => held.get(itemHrid) > 0
    );
    const queue = accountForQueue && useful.length ? calculateQueuedMaterialsForAction(null) : null;
    const contested = useful.some((itemHrid) => queue?.get(itemHrid) > 0);
    const freeStock = (crafted) => {
        let stockOf = contested ? none : (itemHrid) => held.get(itemHrid) || 0;
        // As the list counts it: the plan's crafts as if none were done, then those still to do
        for (let pass = 0; contested && pass < 2; pass++) {
            const own = expand(crafted, stockOf).used;
            if (baseOf) own.set(roots.at(-1)[0], { [baseOf]: roots.at(-1)[1] });
            const spokenFor = queue.without(own);
            stockOf = (itemHrid) => Math.max(0, (held.get(itemHrid) || 0) - (spokenFor.get(itemHrid) || 0));
        }
        return stockOf;
    };
    const crafted = useful.length ? choose(freeStock, (itemHrid) => !fromScratch.has(itemHrid)) : fromScratch;

    const describe = ({ itemHrid, quantity, actionHrid, actions, children }) => {
        const isCoin = itemHrid === '/items/coin';
        const buyPrice = isCoin ? 1 : priceOf(itemHrid);
        const made = children.map(describe);
        const madeCost = made.reduce((sum, child) => sum + child.totalCost, 0);
        const totalCost = actionHrid ? madeCost : quantity > 0 ? (buyPrice ?? Infinity) * quantity : 0;
        return {
            itemHrid,
            itemName: isCoin ? 'Coin' : dataManager.getItemDetails(itemHrid)?.name || itemHrid.split('/').pop(),
            quantity,
            strategy: actionHrid ? 'craft' : 'buy',
            unitCost: quantity > 0 ? totalCost / quantity : 0,
            totalCost,
            buyPrice,
            craftCost: actionHrid && quantity > 0 ? totalCost / quantity : null,
            actionHrid,
            actionsNeeded: actions,
            children: made,
        };
    };
    return expand(crafted, none).nodes.map(describe);
}

/**
 * Flatten a plan into what is still missing from an inventory.
 *
 * The plan must already be sized for the real total wanted — the caller plans
 * for `numActions × outputCount` units and this reads the quantities off that
 * tree. Scaling a one-unit plan's quantities instead is the bug this replaces:
 * a one-unit plan's buy counts are already a whole action's worth (rounded up),
 * so multiplying them by units-of-output overcounted a multi-output recipe by
 * its outputCount again.
 *
 * An owned intermediate is credited at its own craft node before that node is
 * expanded: owning the leather means the plan buys hide only for the leather
 * still short, never for all of it. The credit is drawn from one shared ledger,
 * so the same stock cannot cover two nodes that hold the same intermediate. The
 * root is never credited — owning copies of the item the player asked to craft
 * must not shrink the run they requested.
 *
 * Coins are skipped (not bought on the marketplace); untradable items are
 * reported with `isTradeable: false` so the caller can leave them off the tabs.
 *
 * @param {Object} plan - A node from {@link computeBestCraftingPlan}
 * @param {Array<Object>} inventory - Inventory rows ({itemHrid, count, enhancementLevel,
 *   itemLocationHrid}); a row naming a location other than `/item_locations/inventory` is
 *   not credited, since a recipe cannot spend an equipped or listed copy
 * @param {Object} [options] - Options
 * @param {boolean} [options.includeHeld=false] - Also list what the bag already covers (`missing: 0`, `required`
 *   the units the plan spends), intermediates included: what a reservation claims, where a shopping list wants
 *   only the lines still short
 * @returns {Array<{itemHrid: string, itemName: string, missing: number, required: number, isTradeable: boolean}>}
 *   One line per buy item still short, aggregated across branches
 */
export function collectMissingMaterials(plan, inventory, { includeHeld = false } = {}) {
    const needed = new Map(); // itemHrid → { itemName, quantity }
    const rows = Array.isArray(inventory) ? inventory : [];

    // One shared, mutable ledger. Only unenhanced copies count — an enhanced
    // piece is not a material — and only a copy actually sitting in the bag:
    // `getInventory()` mixes inventory, equipped and listed copies into one
    // array with `itemLocationHrid` the only thing telling them apart, and a
    // recipe consumes the bag, never a slot a piece of gear is worn in. A row
    // with no location at all (a hand-built plan in a test) is kept, matching
    // this function's behaviour before location was ever considered.
    const stock = new Map();
    const ownedStock = new Map();
    const plannedSurplus = new Map();
    for (const row of rows) {
        if (row.enhancementLevel) continue;
        if (row.itemLocationHrid && row.itemLocationHrid !== INVENTORY_LOCATION) continue;
        stock.set(row.itemHrid, (stock.get(row.itemHrid) || 0) + (row.count || 0));
        ownedStock.set(row.itemHrid, (ownedStock.get(row.itemHrid) || 0) + (row.count || 0));
    }
    const creditedOwnedStock = new Map(); // itemHrid → bag units already allocated to plan steps
    const artisanMode = getArtisanMaterialMode();

    (function walk(node, scale, isRoot, quantityOverride) {
        if (!node) return;
        const quantity = quantityOverride !== undefined ? quantityOverride : node.quantity * scale;

        if (node.strategy === 'buy') {
            if (node.itemHrid === '/items/coin' || !(quantity > 0)) return;
            // Allocate bag stock to this buy leg before earlier planned output,
            // matching normalizePlannedSurplus and the guided walk's traversal.
            const held = ownedStock.get(node.itemHrid) || 0;
            const usedOwned = Math.min(held, quantity);
            if (usedOwned > 0) {
                ownedStock.set(node.itemHrid, held - usedOwned);
                stock.set(node.itemHrid, Math.max(0, (stock.get(node.itemHrid) || 0) - usedOwned));
                creditedOwnedStock.set(node.itemHrid, (creditedOwnedStock.get(node.itemHrid) || 0) + usedOwned);
            }
            const afterOwned = quantity - usedOwned;
            // Later crafts must not retroactively shrink an earlier buy leg.
            const surplus = plannedSurplus.get(node.itemHrid) || 0;
            const usedPlanned = Math.min(surplus, afterOwned);
            if (usedPlanned > 0) {
                plannedSurplus.set(node.itemHrid, surplus - usedPlanned);
                stock.set(node.itemHrid, Math.max(0, (stock.get(node.itemHrid) || 0) - usedPlanned));
            }
            const remaining = afterOwned - usedPlanned;
            if (!(remaining > 0)) return;
            const line = needed.get(node.itemHrid);
            if (line) line.quantity += remaining;
            else needed.set(node.itemHrid, { itemName: node.itemName, quantity: remaining });
            return;
        }

        // A craft node without a quantity carries no scale of its own; walk it
        // through untouched rather than crediting against a number that is not there.
        let childScale = scale;
        // Whole actions the remainder actually costs, when known — see below. Carried
        // out of the `if` so the children loop can re-derive from it directly.
        let actionsForRemainder = null;
        if (!isRoot && node.quantity > 0) {
            const held = stock.get(node.itemHrid) || 0;
            const used = Math.min(held, quantity);
            if (used > 0) {
                stock.set(node.itemHrid, held - used);
                // A previous plan node may have produced surplus into `stock`.
                // Only real bag inventory is added back to the required total:
                // the caller subtracts that inventory once more, while planned
                // surplus is already accounted for by the fewer actions below.
                const owned = ownedStock.get(node.itemHrid) || 0;
                const ownedUsed = Math.min(owned, used);
                if (ownedUsed > 0) {
                    ownedStock.set(node.itemHrid, owned - ownedUsed);
                    creditedOwnedStock.set(node.itemHrid, (creditedOwnedStock.get(node.itemHrid) || 0) + ownedUsed);
                }
                const surplusHeld = plannedSurplus.get(node.itemHrid) || 0;
                const surplusUsed = Math.min(surplusHeld, used - ownedUsed);
                if (surplusUsed > 0) plannedSurplus.set(node.itemHrid, surplusHeld - surplusUsed);
            }
            const remaining = quantity - used;
            if (!(remaining > 0)) return;
            // The children were sized per whole action, so the uncovered
            // remainder is expanded in whole actions too; the artisan reduction
            // already baked into those child quantities rides along untouched.
            //
            // How many actions the remainder costs is `ceil(remaining / outputCount)`,
            // and only `outputCount` can say so. Deriving the yield as
            // `quantity / actionsNeeded` understates it whenever the quantity is not a
            // whole number of actions — 10 units of a 3-per-action intermediate reads as
            // 2.5 per action — so the remainder was billed extra actions, and the
            // materials under them bought for nothing. Nodes built without an
            // `outputCount` (hand-assembled plans) keep the ratio as the upper bound it is.
            if (node.actionsNeeded > 0) {
                actionsForRemainder =
                    node.outputCount > 0
                        ? Math.ceil(remaining / node.outputCount)
                        : Math.ceil(node.actionsNeeded * (remaining / node.quantity));
                childScale = actionsForRemainder / node.actionsNeeded;
            } else {
                childScale = remaining / node.quantity;
            }
            // Whole actions can leave output beyond this node's own demand. That
            // output remains available to another branch that needs the same
            // item, just like stock already in the bag.
            if (node.outputCount > 0 && actionsForRemainder !== null) {
                const surplus = actionsForRemainder * node.outputCount - remaining;
                if (surplus > 0) {
                    stock.set(node.itemHrid, (stock.get(node.itemHrid) || 0) + surplus);
                    plannedSurplus.set(node.itemHrid, (plannedSurplus.get(node.itemHrid) || 0) + surplus);
                }
            }
        }

        for (const child of node.children || []) {
            // A remainder sized in whole actions re-derives each recipe-scaled child at
            // the artisan mode's own rounding for THAT many actions, rather than
            // linearly scaling a total that was rounded for the full run's action count.
            // Hybrid mode rounds differently on either side of its 100-action threshold,
            // so a full run of 150 (expected-value) with a 40-action remainder (still
            // worst-case) disagree, and the linear scale silently kept the wrong one.
            if (actionsForRemainder !== null && child.craftInputMeta) {
                const {
                    countPerAction,
                    artisanBonus: childArtisanBonus,
                    noProcBonus: childNoProc,
                } = child.craftInputMeta;
                const childQty = artisanInputTotal(
                    countPerAction,
                    billedBonus(childArtisanBonus, childNoProc, artisanMode, actionsForRemainder),
                    actionsForRemainder,
                    artisanMode
                );
                walk(child, 1, false, childQty);
            } else if (actionsForRemainder !== null && child.isUpgradeItem) {
                // Upgrade items are never reduced or rounded — exactly one per action.
                walk(child, 1, false, actionsForRemainder);
            } else {
                walk(child, childScale, false);
            }
        }
        // A merged walk's own task: what it makes supplies the other tasks' legs, walked after it
        if (node.taskOutput > 0) {
            stock.set(node.itemHrid, (stock.get(node.itemHrid) || 0) + node.taskOutput);
            plannedSurplus.set(node.itemHrid, (plannedSurplus.get(node.itemHrid) || 0) + node.taskOutput);
        }
    })(plan, 1, true);

    // The game omits `isTradable` on untradable items, so a known item is tradable only when it
    // says so; an item with no details at all keeps counting as tradable.
    const tradeable = (itemDetails) => !itemDetails || itemDetails.isTradable === true;
    const missing = [];
    for (const [itemHrid, line] of needed) {
        const required = Math.ceil(line.quantity);
        const owned = ownedStock.get(itemHrid) || 0;
        const short = Math.max(0, required - owned);
        if (short <= 0) continue;
        // The caller re-subtracts the player's real inventory from `required`.
        // Count owned stock spent by craft nodes, but not output surplus already
        // deducted from this buy leg's shortfall.
        missing.push({
            itemHrid,
            itemName: line.itemName,
            missing: short,
            required: short + owned + (creditedOwnedStock.get(itemHrid) || 0),
            isTradeable: tradeable(dataManager.getItemDetails(itemHrid)),
        });
    }
    if (includeHeld) {
        const listed = new Set(missing.map((line) => line.itemHrid));
        for (const [itemHrid, credited] of creditedOwnedStock) {
            if (listed.has(itemHrid) || !(credited > 0)) continue;
            const itemDetails = dataManager.getItemDetails(itemHrid);
            missing.push({
                itemHrid,
                itemName: itemDetails?.name || itemHrid,
                missing: 0,
                required: Math.ceil(credited),
                isTradeable: tradeable(itemDetails),
            });
        }
    }
    return missing;
}
