/**
 * Profit Calculator Module
 * Calculates production costs and profit for crafted items
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { getCommunityProductionEfficiency } from '../../utils/community-buffs.js';
import { getActionEfficiencyContext } from '../../utils/efficiency.js';
import { calculateBonusRevenue } from '../../utils/bonus-revenue-calculator.js';
import { getProductionCostDetailed } from '../../utils/enhancement-pricing.js';
import { getItemPrice, getItemPrices, getPricingMode } from '../../utils/market-data.js';
import {
    INVIGORATION_ACTION_TYPES,
    PROSPERITY_ACTION_TYPES,
    SKILLING_SPECIAL_STATS,
    drinkOutcomes,
    mixOutcomes,
    talismanStat,
} from '../../utils/talisman-bonuses.js';
import { MIN_ACTION_TIME_SECONDS, SECONDS_PER_HOUR } from '../../utils/profit-constants.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { artisanBonusFor } from '../../utils/artisan-bonus.js';
import { ARTISAN_MATERIAL_MODE } from '../../utils/artisan-material-mode.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import {
    calculateActionsPerHour,
    calculatePriceAfterTax,
    calculateSaleTax,
    calculateValueAfterTax,
    calculateProfitPerAction,
    calculateProfitPerDay,
    calculateTeaCostsPerHour,
    createPriceCache,
    resolveItemPrice,
} from '../../utils/profit-helpers.js';
import { findProducingAction, findProducingActions } from '../../utils/production-index.js';
import { upgradeOutputLevels } from '../../utils/upgrade-enhancement.js';

/** Figures per hour, which Invigoration's outcomes share by the time each takes up */
const HOURLY_FIELDS = [
    'actionsPerHour',
    'itemsPerHour',
    'totalItemsPerHour',
    'gourmetBonusItems',
    'materialCostPerHour',
    'revenuePerHour',
    'marketTax',
    'bonusRevenue',
    'prosperityCoinsPerHour',
    'profitPerHour',
    'profitPerDay',
];

/** The parts of a bonus drop that grow with the number of crafts rolling it */
const DROP_AMOUNT_FIELDS = ['dropRate', 'dropsPerHour', 'dropsPerAction', 'revenuePerHour', 'revenuePerAction'];

/**
 * A bonus drop for a share of the crafts that roll it.
 * @param {Object} drop - From calculateBonusRevenue
 * @param {number} share
 * @returns {Object}
 */
const scaleDrop = (drop, share) => ({
    ...drop,
    ...Object.fromEntries(DROP_AMOUNT_FIELDS.map((key) => [key, drop[key] * share])),
});

/**
 * ProfitCalculator class handles profit calculations for production actions
 */
class ProfitCalculator {
    constructor() {
        // Cached static game data, valid for the client data object they came from:
        // a game patch swaps a new copy into the data manager mid-session
        this._itemDetailMap = null;
        this._actionDetailMap = null;
        this._communityBuffMap = null;
        this._clientDataSource = null;
    }

    /**
     * The data manager's client data, dropping the cached maps when it is a different
     * copy from the one they were taken from.
     * @returns {Object|null} Init client data
     * @private
     */
    _currentClientData() {
        const initData = dataManager.getInitClientData();
        if (initData !== this._clientDataSource) {
            this._itemDetailMap = null;
            this._actionDetailMap = null;
            this._communityBuffMap = null;
            this._clientDataSource = initData;
        }
        return initData;
    }

    /**
     * Get item detail map (lazy-loaded and cached)
     * @returns {Object} Item details map from init_client_data
     */
    getItemDetailMap() {
        const initData = this._currentClientData();
        if (!this._itemDetailMap) {
            this._itemDetailMap = initData?.itemDetailMap || {};
        }
        return this._itemDetailMap;
    }

    /**
     * Get action detail map (lazy-loaded and cached)
     * @returns {Object} Action details map from init_client_data
     */
    getActionDetailMap() {
        const initData = this._currentClientData();
        if (!this._actionDetailMap) {
            this._actionDetailMap = initData?.actionDetailMap || {};
        }
        return this._actionDetailMap;
    }

    /**
     * Get community buff map (lazy-loaded and cached)
     * @returns {Object} Community buff details map from init_client_data
     */
    getCommunityBuffMap() {
        const initData = this._currentClientData();
        if (!this._communityBuffMap) {
            this._communityBuffMap = initData?.communityBuffTypeDetailMap || {};
        }
        return this._communityBuffMap;
    }

    /**
     * Calculate profit for a crafted item
     * @param {string} itemHrid - Item HRID
     * @param {Object} [options] - Options
     * @param {string} [options.actionHrid] - The recipe this calculation is about. Pass it whenever
     *   the caller started from an action rather than from an item: two recipes can yield the same
     *   output, and without this the answer is about whichever one the lookup happens to pick.
     * @param {boolean} [options.keepSellTax=false] - Ignore the personal-use sell-tax exclusion
     *   (`profitCalc_excludeSellTax`) and always deduct the market tax. Item tooltips, market
     *   sorting, optimizers and planners pass it: they value output as a sale.
     * @param {number} [options.upgradeItemLevel=0] - Enhancement level of the upgrade item the
     *   action consumes (the stack the player selected). The input is priced at that level and the
     *   output at the level the craft carries over (70% with a chance of one more, or all of it for
     *   a recipe that retains enhancement). Callers with no selected stack leave it at +0.
     * @param {{equipment: Map, drinks: Array}|null} [options.actionContext=null] - Gear and drinks to
     *   cost the action with (a queued row's own loadout); the per-skill default when omitted
     * @param {string|null} [options.upgradeCraftArtisanMode=null] - ARTISAN_MATERIAL_MODE.WORST_CASE bills a
     *   crafted upgrade item's own inputs rounded up per craft; null keeps the averaged bill
     * @param {boolean} [options.upgradeItemOwned=false] - The upgrade item is one the caller already holds, so it is
     *   not crafted: no crafting chain time is added to the action, and none of what that crafting yields. The
     *   material lines are unchanged: the caller that sets this prices the upgrade item itself.
     * @param {Object|null} [options.recipe=null] - An action detail to cost in place of the game's own, for a recipe as
     *   it was before a game update. Only this action is replaced: prices, gear, drinks and every other recipe
     *   (the craft cost of its inputs included) stay today's
     * @returns {Promise<Object|null>} Profit data or null if not craftable
     */
    async calculateProfit(itemHrid, options = {}) {
        // Invigoration is two outcomes (the drinks as they are, or twice as strong). Efficiency clamps level
        // efficiency and the profit multiplies efficiency by Gourmet, so each outcome is worked out whole and the
        // results are weighted, rather than the drinks being averaged first.
        if (!options.actionContext?.drinkOutcome) {
            const action = this.findProductionAction(itemHrid, options);
            const type = action && (options.recipe ?? dataManager.getActionDetails(action.actionHrid))?.type;
            if (INVIGORATION_ACTION_TYPES.includes(type)) {
                const resolved = options.actionContext ?? resolveActionContext(type);
                const outcomes = drinkOutcomes(resolved.equipment, type);
                if (outcomes.length > 1) {
                    // No await here: the tiles arm the scroll simulation around the synchronous part of this call,
                    // and each outcome's arithmetic finishes before its promise is returned
                    const runs = outcomes.map(({ outcome }) =>
                        this.calculateProfitOutcome(itemHrid, {
                            ...options,
                            actionContext: { ...resolved, drinkOutcome: outcome },
                        })
                    );
                    return Promise.all(runs).then((values) => {
                        if (values.some((value) => !value)) return null;
                        const parts = values.map((value, index) => ({ weight: outcomes[index].weight, value }));
                        const mixed = this.mixProfitOutcomes(parts);
                        // The outcomes behind the mix, for a reader whose arithmetic is not linear in them (the
                        // held-materials line divides by Gourmet). Not enumerable, so a spread or a further mix
                        // never carries it and every other reader sees the same object as before. Its reader compares
                        // figures per finished item, so each outcome weighs by the items it makes.
                        const runs = this.hourShares(parts).map(({ weight, value }) => ({
                            weight: (weight * value.totalItemsPerHour) / mixed.totalItemsPerHour,
                            value,
                        }));
                        Object.defineProperty(mixed, 'outcomeRuns', { value: runs, enumerable: false });
                        return mixed;
                    });
                }
            }
        }
        return this.calculateProfitOutcome(itemHrid, options);
    }

    /**
     * The share of an hour each Invigoration outcome of the final action takes up.
     *
     * That is its chance, unless the hour also holds the upgrade item's crafting: the final action then fills only
     * part of the hour, and an outcome that finishes more crafts needs more upgrade items, so more of the hour.
     * @param {Array<{weight: number, value: Object}>} parts - Each outcome's chance and profit data
     * @returns {Array<{weight: number, value: Object}>} The same outcomes weighted by their time, adding up to 1
     */
    hourShares(parts) {
        const spans = parts.map(
            ({ weight, value }) => weight * (value.actionTime / (value.actionTime - (value.upgradeChainSeconds || 0)))
        );
        const total = spans.reduce((sum, span) => sum + span, 0);
        if (!(total > 0) || !Number.isFinite(total)) return parts;
        return parts.map(({ value }, index) => ({ weight: spans[index] / total, value }));
    }

    /**
     * The weighted average of the Invigoration outcomes' profits.
     *
     * Hourly figures are weighted by the time each outcome takes up ({@link hourShares}: its chance, when no upgrade
     * item is crafted). A figure per craft (Gourmet copies, materials, profit) is weighted by the crafts each outcome
     * makes: the doubled drinks give more efficiency, so more of the crafts finished in an hour carry their stronger
     * Gourmet and Artisan. A reader that multiplies a figure per craft by the crafts per hour (the queue, tasks, the
     * action totals) then gets the hourly figure back.
     * @param {Array<{weight: number, value: Object}>} parts - Each outcome's chance and profit data
     * @returns {Object} Profit data
     */
    mixProfitOutcomes(parts) {
        const mixed = mixOutcomes(parts);
        const shares = this.hourShares(parts);
        const craftsPerHour = (value) => value.actionsPerHour * value.efficiencyMultiplier;
        const totalCrafts = shares.reduce((sum, { weight, value }) => sum + weight * craftsPerHour(value), 0);
        if (!(totalCrafts > 0)) return mixed;
        const pickMix = (weighted, keys) =>
            mixOutcomes(
                weighted.map(({ weight, value }) => ({
                    weight,
                    value: Object.fromEntries(keys.map((key) => [key, value[key]])),
                }))
            );
        const crafts = shares.map(({ weight, value }) => ({
            weight: (weight * craftsPerHour(value)) / totalCrafts,
            value,
        }));
        Object.assign(
            mixed,
            pickMix(shares, HOURLY_FIELDS),
            pickMix(crafts, ['gourmetBonus', 'artisanBonus', 'materialCosts', 'totalMaterialCost'])
        );
        mixed.costPerItem = mixed.totalMaterialCost / (mixed.outputAmount * (1 + mixed.gourmetBonus));
        mixed.profitPerItem = mixed.profitPerHour / mixed.totalItemsPerHour;
        mixed.profitPerAction = calculateProfitPerAction(mixed.profitPerHour, totalCrafts);
        // The rate of actions and the efficiency on them multiply to the crafts the hour really holds
        mixed.efficiencyMultiplier = totalCrafts / mixed.actionsPerHour;
        if (mixed.upgradeChainCrafted) mixed.actionTime = SECONDS_PER_HOUR / mixed.actionsPerHour;
        return mixed;
    }

    /**
     * One Invigoration outcome of {@link calculateProfit} (the only outcome when the line is not worn).
     * @param {string} itemHrid
     * @param {Object} [options] - As calculateProfit
     * @returns {Promise<Object|null>}
     */
    async calculateProfitOutcome(
        itemHrid,
        {
            actionHrid,
            keepSellTax = false,
            upgradeItemLevel = 0,
            actionContext = null,
            upgradeCraftArtisanMode = null,
            upgradeItemOwned = false,
            recipe = null,
        } = {}
    ) {
        // Get item details
        const itemDetails = dataManager.getItemDetails(itemHrid);
        if (!itemDetails) {
            return null;
        }

        // Find the action that produces this item
        const action = this.findProductionAction(itemHrid, { actionHrid, recipe });
        if (!action) {
            return null; // Not a craftable item
        }

        // Get character skills for efficiency calculations
        const skills = dataManager.getSkills();
        if (!skills) {
            return null;
        }

        const actionDetails = recipe ?? dataManager.getActionDetails(action.actionHrid);
        if (!actionDetails) {
            return null;
        }

        // Initialize price cache for this calculation
        const getCachedPrice = createPriceCache(getItemPrice);

        // Get character level for the action's skill
        const skillLevel = this.getSkillLevel(skills, actionDetails.type);

        // Community efficiency must be computed here (uses class-internal cache)
        const communityBuffLevel = dataManager.getCommunityBuffLevel('/community_buff_types/production_efficiency');
        const communityEfficiency = this.calculateCommunityBuffBonus(communityBuffLevel, actionDetails.type);

        const effCtx = getActionEfficiencyContext(actionDetails, {
            isProduction: true,
            communityEfficiency,
            actionContext,
        });

        const {
            equipment: characterEquipment,
            drinkSlots: activeDrinks,
            drinkConcentration,
            itemDetailMap,
            actionTime,
            artisanBonus,
            gourmetBonus,
            processingBonus,
            equipmentEfficiency,
            equipmentEfficiencyItems,
            houseEfficiency,
            teaEfficiency,
            achievementEfficiency,
            personalEfficiency,
            actionLevelBonus,
            teaSkillLevelBonus,
            baseRequirement,
            speedBonus: equipmentSpeedBonus,
            personalSpeedBonus,
            efficiencyBreakdown,
            efficiencyMultiplier,
        } = effCtx;

        const { totalEfficiency, levelEfficiency, effectiveRequirement } = efficiencyBreakdown;

        // Enhancement level of the upgrade input, normalized once: the timing block below and the
        // material costing must agree on it, and an enhanced input is bought, never crafted.
        const upgradeLevel = actionDetails.upgradeItemHrid ? Math.max(0, Math.floor(Number(upgradeItemLevel) || 0)) : 0;

        // Personal-use toggle: no tax at all. Not flagged for Iron Cow, already untaxed.
        const excludeSellTax =
            !keepSellTax &&
            !isIronCowCharacter() &&
            config.getSettingValue('profitCalc_excludeSellTax', false) === true;

        // A given setup's own Artisan, for every craft cost under this action: the upgrade chain and an input that
        // is only priced by crafting it. Averaged over Invigoration's outcomes, which each of those crafts rolls
        const artisan = actionContext
            ? {
                  type: actionDetails.type,
                  bonus: artisanBonusFor({
                      equipment: characterEquipment,
                      drinks: activeDrinks,
                      itemDetailMap,
                      actionType: actionDetails.type,
                  }),
              }
            : null;

        // How the upgrade item is crafted, when crafting it beats buying it (null when it is bought).
        // "Direct recipe only" buys it at market, so there is no chain to add. An item the caller already
        // holds adds nothing either: no crafting time and nothing that crafting would yield.
        const upgradeCraft =
            upgradeLevel === 0
                ? this.upgradeCraftPlan(actionDetails, {
                      actionContext,
                      artisanMode: upgradeCraftArtisanMode,
                      artisan,
                      excludeSellTax,
                  })
                : null;
        const upgradeChain = upgradeItemOwned ? null : upgradeCraft;
        // The caller multiplies the crafts of the whole chain by this action's efficiency, so the chain's time is
        // stated at that efficiency. The game's minimum action time applies to each action, not to them together.
        const upgradeChainSeconds = upgradeChain ? upgradeChain.seconds * efficiencyMultiplier : 0;
        const effectiveActionTime = upgradeChain
            ? Math.max(MIN_ACTION_TIME_SECONDS, actionTime) + upgradeChainSeconds
            : actionTime;

        // The levels an enhanced upgrade output can land on and how likely each is. Exposed on
        // the result so the liquidity cap measures the book each variant actually sells into
        // rather than the +0 one (see sellsFromProfitData).
        const outputVariants =
            upgradeLevel > 0
                ? upgradeOutputLevels(upgradeLevel, { retainAll: Boolean(actionDetails.retainAllEnhancement) }).map(
                      ({ level, weight }) => ({ itemHrid, enhancementLevel: level, weight })
                  )
                : null;

        // Actions per hour (base rate without efficiency)
        const actionsPerHour = calculateActionsPerHour(effectiveActionTime);

        // Get output amount (how many items per action)
        // Use 'count' field from action output
        const outputAmount = action.count || action.baseAmount || 1;

        // efficiencyMultiplier comes from effCtx destructuring above

        // Items produced per hour (with efficiency multiplier)
        const itemsPerHour = actionsPerHour * outputAmount * efficiencyMultiplier;

        // Extra items from Gourmet (Brewing/Cooking bonus)
        // Statistical average: itemsPerHour × gourmetChance
        const gourmetBonusItems = itemsPerHour * gourmetBonus;

        // Total items per hour (base + gourmet bonus)
        const totalItemsPerHour = itemsPerHour + gourmetBonusItems;

        // Calculate material costs (with artisan reduction if applicable)
        const materialCosts = this.calculateMaterialCosts(actionDetails, artisanBonus, {
            upgradeItemLevel: upgradeLevel,
            upgradeCraft,
            artisan,
        });

        // Total material cost per action
        const totalMaterialCost = materialCosts.reduce((sum, mat) => sum + mat.totalCost, 0);

        // Get market price for the item, reconciled against the official value map the
        // same way the output price below is: a raw `marketAPI.getPrice` here reported an
        // empty order book as {ask: 0, bid: 0} even for an item the value-filling patch
        // prices, which made every `itemPrice.ask > 0` gate downstream (the tooltip's
        // profit-vs-cost-only display, the own-use compare's buy figure) read "no market
        // data" for an item this very function just computed a profit for.
        const itemPrice = getItemPrices(itemHrid, 0) || { ask: 0, bid: 0 };

        // Get output price based on pricing mode setting
        // Uses 'profit' context with 'sell' side to get correct sell price
        const rawOutputPrice =
            upgradeLevel > 0
                ? this.expectedUpgradeOutputPrice(itemHrid, upgradeLevel, actionDetails, getCachedPrice)
                : getCachedPrice(itemHrid, { context: 'profit', side: 'sell' });
        const outputPriceMissing = rawOutputPrice === null;
        // An enhanced output has no +0 craft cost to fall back on: crafting yields a +0 item
        const craftingFallback =
            outputPriceMissing && upgradeLevel === 0
                ? this.calculateCraftingCostFallback(itemHrid, getCachedPrice, action.actionHrid)
                : 0;
        const outputPriceEstimated = outputPriceMissing && craftingFallback > 0;
        const outputPrice = outputPriceMissing ? craftingFallback : rawOutputPrice;

        // Apply market tax on sales
        // A craft-cost fallback, and an enhanced output's expected price (an average over the upgrade
        // outcomes), are computed figures, not one listing's price: taxed without flooring
        const priceAfterTax =
            outputPriceMissing || upgradeLevel > 0
                ? calculateValueAfterTax(outputPrice)
                : calculatePriceAfterTax(outputPrice);

        // Material cost per unit made. Gourmet copies come out of the same inputs, so they
        // divide the cost; efficiency does not (each repeat consumes its own inputs).
        const costPerItem = totalMaterialCost / (outputAmount * (1 + gourmetBonus));

        // Material costs per hour (accounting for efficiency multiplier)
        // Efficiency repeats the action, consuming materials each time
        const materialCostPerHour = actionsPerHour * totalMaterialCost * efficiencyMultiplier;

        // Revenue per hour (gross, before tax)
        const revenuePerHour = itemsPerHour * outputPrice + gourmetBonusItems * outputPrice;

        // Calculate tea consumption costs (drinks consumed per hour)
        const teaCostData = calculateTeaCostsPerHour({
            drinkSlots: activeDrinks,
            drinkConcentration,
            itemDetailMap,
            getItemPrice: getCachedPrice,
        });
        const teaCosts = teaCostData.costs;
        const totalTeaCostPerHour = teaCostData.totalCostPerHour;

        // Calculate bonus revenue from essence and rare find drops (before profit calculation)
        // What crafting the upgrade item rolls is in the same hour, so it is counted with the action's own
        const bonusRevenue = this.addChainDrops(
            calculateBonusRevenue(actionDetails, actionsPerHour, characterEquipment, itemDetailMap, {
                grossContainers: excludeSellTax,
            }),
            upgradeChain?.drops,
            actionsPerHour
        );

        const hasMissingPrices =
            (outputPriceMissing && !outputPriceEstimated) ||
            materialCosts.some((material) => material.missingPrice) ||
            teaCostData.hasMissingPrices ||
            (bonusRevenue?.hasMissingPrices ?? false);

        // Apply efficiency multiplier to bonus revenue (efficiency repeats the action, including bonus rolls)
        const efficiencyBoostedBonusRevenue = (bonusRevenue?.totalBonusRevenue || 0) * efficiencyMultiplier;

        // Tax each unit sold at its own price, the way the game pays it (qty * floor(price * 0.96)); container
        // bonus EV already includes its contents' tax. Zero for an Iron Cow character, which never has real market
        // access to pay it on. The output's unit tax is the one `priceAfterTax` above took off, so this and the
        // per-unit figure cannot disagree
        const bonusSaleTax = (bonusRevenue?.bonusDrops || []).reduce(
            (sum, drop) => (drop.taxExempt ? sum : sum + drop.dropsPerHour * calculateSaleTax(drop.priceEach)),
            0
        );
        const marketTax = excludeSellTax
            ? 0
            : (itemsPerHour + gourmetBonusItems) * (outputPrice - priceAfterTax) + bonusSaleTax * efficiencyMultiplier;

        // Total costs per hour (materials + teas + market tax)
        const totalCostPerHour = materialCostPerHour + totalTeaCostPerHour + marketTax;

        // Prosperity (talisman Special line, Cheesesmithing, Crafting and Tailoring): with its chance the action also
        // pays coins equal to the vendor value of what it produced. Counted on the items the recipe makes (every
        // efficiency repeat is an action; Gourmet copies are left out, the line's text says "produced by an action").
        // Coins are not sold on the market, so no tax comes off, and they are not in revenuePerHour (which is taxed).
        const prosperity = PROSPERITY_ACTION_TYPES.includes(actionDetails.type)
            ? talismanStat(characterEquipment, SKILLING_SPECIAL_STATS.prosperity)
            : 0;
        const prosperityCoinsPerAction =
            prosperity * (Number(itemDetails.sellPrice) || 0) * outputAmount + (upgradeChain?.coins || 0);
        const prosperityCoinsPerHour = prosperityCoinsPerAction * actionsPerHour * efficiencyMultiplier;

        // Profit per hour (revenue + bonus revenue + Prosperity coins - total costs)
        const profitPerHour =
            revenuePerHour + efficiencyBoostedBonusRevenue + prosperityCoinsPerHour - totalCostPerHour;

        // Profit per item (for display)
        const profitPerItem = profitPerHour / totalItemsPerHour;

        const pricingMode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');

        return {
            itemName: itemDetails.name,
            itemHrid,
            // Which recipe this figure is about. Two actions can yield the same item, so a
            // caller filing the margin against an action needs to know it got the one it meant.
            actionHrid: action.actionHrid,
            productionCandidates: action.candidateActionHrids,
            actionTime: effectiveActionTime,
            // True when the upgrade item is crafted too: that crafting's time is inside actionTime, and what it
            // yields inside bonusRevenue and the Prosperity coins
            upgradeChainCrafted: Boolean(upgradeChain),
            upgradeChainSeconds, // The part of actionTime spent crafting the upgrade item
            // Crafts of the chain per craft of this action, [{actionHrid, crafts}]: a Gourmet copy saves one
            upgradeChainActions: upgradeChain?.actions ?? [],
            actionsPerHour,
            itemsPerHour,
            totalItemsPerHour, // Items/hour including Gourmet bonus
            gourmetBonusItems, // Extra items from Gourmet
            outputAmount,
            outputVariants, // Enhanced upgrade output: [{itemHrid, enhancementLevel, weight}], else null
            materialCosts,
            totalMaterialCost,
            materialCostPerHour, // Material costs per hour (with efficiency)
            teaCosts, // Tea consumption costs breakdown
            totalTeaCostPerHour, // Total tea costs per hour
            costPerItem,
            itemPrice,
            outputPrice, // Output price before tax (bid or ask based on mode)
            outputPriceMissing,
            outputPriceEstimated, // True when outputPriceMissing but crafting cost fallback resolved a price
            priceAfterTax, // Output price after market tax (bid or ask based on mode)
            revenuePerHour,
            marketTax, // Market tax per hour actually deducted (0 for Iron Cow or when excluded)
            excludeSellTax, // True when the personal-use sell-tax exclusion shaped this figure
            profitPerItem,
            profitPerHour,
            profitPerAction: calculateProfitPerAction(profitPerHour, actionsPerHour * efficiencyMultiplier), // Profit per action
            profitPerDay: calculateProfitPerDay(profitPerHour), // Profit per day
            bonusRevenue, // Bonus revenue from essences and rare finds
            prosperity, // Talisman Prosperity chance (coins equal to the vendor value of the output)
            prosperityCoinsPerAction, // Untaxed coins per action from Prosperity
            prosperityCoinsPerHour, // Untaxed coins per hour from Prosperity (already inside profitPerHour)
            hasMissingPrices,
            totalEfficiency, // Total efficiency percentage
            levelEfficiency, // Level advantage efficiency
            houseEfficiency, // House room efficiency
            equipmentEfficiency, // Equipment efficiency
            equipmentEfficiencyItems, // Per-item equipment efficiency breakdown
            teaEfficiency, // Tea buff efficiency
            communityEfficiency, // Community buff efficiency
            achievementEfficiency, // Achievement buff efficiency
            personalEfficiency, // Personal buff (seal) efficiency
            actionLevelBonus, // Action Level bonus from teas (e.g., Artisan Tea)
            artisanBonus, // Artisan material cost reduction
            gourmetBonus, // Gourmet bonus item chance
            processingBonus, // Processing conversion chance
            drinkConcentration, // Drink Concentration stat
            teaSkillLevelBonus, // Tea skill level bonus (e.g., +8 from Ultra Cheesesmithing Tea)
            efficiencyMultiplier,
            equipmentSpeedBonus,
            personalSpeedBonus, // Personal buff (seal) speed bonus
            skillLevel,
            baseRequirement, // Base requirement level
            effectiveRequirement, // Requirement after Action Level bonus
            requiredLevel: effectiveRequirement, // For backwards compatibility
            pricingMode, // Pricing mode for display
        };
    }

    /**
     * The crafting of a recipe's upgrade item, when that beats buying it.
     * @param {Object} actionDetails - The final action
     * @param {Object} [options]
     * @param {{equipment: Map, drinks: Array}|null} [options.actionContext=null] - The final action's setup
     * @param {string|null} [options.artisanMode=null] - See calculateProfit's `upgradeCraftArtisanMode`
     * @param {{type: string, bonus: number}|null} [options.artisan=null] - The Artisan reduction of `actionContext`
     * @param {boolean} [options.excludeSellTax=false] - Value the drops with no market tax
     * @returns {Object|null} From {@link planCraft}, or null when the item is bought (or crafting is switched off)
     */
    upgradeCraftPlan(
        actionDetails,
        { actionContext = null, artisanMode = null, artisan = null, excludeSellTax = false } = {}
    ) {
        const upgradeItemHrid = actionDetails.upgradeItemHrid;
        if (!upgradeItemHrid || upgradeItemHrid === '/items/coin') return null;
        if (!config.getSetting('profitCalc_craftUpgradeItems') || config.getSetting('itemTooltip_detailedProfitFlat')) {
            return null;
        }
        const market = resolveItemPrice(upgradeItemHrid, { context: 'profit', side: 'buy', artisan });
        const plan = this.planCraft(
            upgradeItemHrid,
            // The resolver answers with the item's own craft cost when nothing sells it: that is no offer to buy at
            market.production ? 0 : market.price,
            // A skill the chain shares with the final action is run in the same gear and drinks; any other skill in
            // what the character has set up for it, since a drink only works in its own skill's slots
            { type: actionDetails.type, actionContext, artisanMode, artisan, excludeSellTax }
        );
        return plan?.crafted ? plan : null;
    }

    /**
     * What it takes to craft one copy of an item, down its chain of upgrade items, and what that crafting yields.
     *
     * Every craft of the chain is an ordinary action: it rolls its own essence and rare drops, Prosperity pays on it
     * (Cheesesmithing, Crafting and Tailoring), and Gourmet can add a copy (Brewing), which saves that share of a
     * craft. None of that is in the craft-or-buy choice: crafting is chosen when its materials cost less than buying,
     * the choice getProductionCostDetailed makes. An item nothing sells has to be crafted.
     *
     * @param {string} itemHrid - The item to craft
     * @param {number|null} buyPrice - What buying it costs, 0 or null when nothing sells it
     * @param {Object} setup - See {@link upgradeCraftPlan}; `type` is the final action's
     * @param {Set<string>} [seen] - Items already on the way down, so a recipe cycle ends
     * @returns {{crafted: boolean, cost: number, rawCost: number, partial: boolean, seconds: number,
     *   actions: Array<{actionHrid: string, crafts: number}>, drops: Array<Object>, coins: number}|null} Per copy:
     *   `cost` is its materials (yields not taken off), `rawCost` the shared craft cost before Gourmet, `drops` are
     *   bonus drops as calculateBonusRevenue lists them, at one action an hour. Null when it cannot be crafted
     */
    planCraft(itemHrid, buyPrice, setup, seen = new Set()) {
        if (seen.has(itemHrid)) return null;
        seen.add(itemHrid);
        const producer = findProducingAction(itemHrid, {
            primaryOnly: true,
            actionDetailMap: this.getActionDetailMap(),
        });
        const mode = getPricingMode('profit', 'buy');
        const raw = getProductionCostDetailed(itemHrid, mode, 'profit', setup.artisanMode, setup.artisan);
        if (!producer || !(raw.cost > 0)) return null;
        const { action, actionHrid, output } = producer;
        const count = output.count || 1;

        // Each Invigoration outcome's efficiency, and its Gourmet over the crafts it makes
        const { equipment, drinks } =
            (action.type === setup.type && setup.actionContext) || resolveActionContext(action.type);
        const outcomes = drinkOutcomes(equipment, action.type).map(({ outcome, weight }) => ({
            weight,
            ctx: getActionEfficiencyContext(action, {
                isProduction: true,
                communityEfficiency: getCommunityProductionEfficiency(action.type),
                actionContext: { equipment, drinks, drinkOutcome: outcome },
            }),
        }));
        const efficiency = outcomes.reduce((sum, { weight, ctx }) => sum + weight * ctx.efficiencyMultiplier, 0);
        const perCraft = (key) =>
            outcomes.reduce((sum, { weight, ctx }) => sum + weight * ctx.efficiencyMultiplier * ctx[key], 0) /
            efficiency;
        const gourmet = perCraft('gourmetBonus');
        const copies = count * (1 + gourmet);

        // One craft, before it is spread over the copies it makes
        let materials = raw.cost * count;
        let upgradePaid = 0;
        let partial = Boolean(raw.partial);
        let seconds = Math.max(MIN_ACTION_TIME_SECONDS, outcomes[0].ctx.actionTime) / efficiency;
        const actions = [{ actionHrid, crafts: 1 }];
        const drops = [
            ...(calculateBonusRevenue(action, 1, equipment, this.getItemDetailMap(), {
                grossContainers: setup.excludeSellTax,
            })?.bonusDrops || []),
        ];
        const prosperity = PROSPERITY_ACTION_TYPES.includes(action.type)
            ? talismanStat(equipment, SKILLING_SPECIAL_STATS.prosperity)
            : 0;
        let coins = prosperity * (Number(dataManager.getItemDetails(itemHrid)?.sellPrice) || 0) * count;

        if (action.upgradeItemHrid) {
            const price = getItemPrice(action.upgradeItemHrid, { mode, side: 'buy' }) || 0;
            const inner = this.planCraft(action.upgradeItemHrid, price, setup, seen);
            // What the shared craft cost paid for it; `inner.cost` is what it costs here
            upgradePaid = inner?.crafted ? inner.rawCost : price;
            if (inner?.crafted) {
                materials += inner.cost - upgradePaid;
                partial ||= inner.partial;
                seconds += inner.seconds;
                actions.push(...inner.actions);
                drops.push(...inner.drops);
                coins += inner.coins;
            }
        }

        // The shared craft cost averages Artisan over Invigoration's outcomes by their chance; the doubled one makes
        // more of the crafts. Under the worst-case mode each craft is billed whole, so its bill stands
        if (outcomes.length > 1 && setup.artisanMode !== ARTISAN_MATERIAL_MODE.WORST_CASE) {
            const byChance = outcomes.reduce((sum, { weight, ctx }) => sum + weight * ctx.artisanBonus, 0);
            materials += (raw.cost * count - upgradePaid) * ((1 - perCraft('artisanBonus')) / (1 - byChance) - 1);
        }

        return {
            crafted: !(buyPrice > 0) || raw.cost < buyPrice,
            cost: materials / copies,
            rawCost: raw.cost,
            partial,
            seconds: seconds / copies,
            actions: actions.map(({ actionHrid: hrid, crafts }) => ({ actionHrid: hrid, crafts: crafts / copies })),
            drops: drops.map((drop) => scaleDrop(drop, 1 / copies)),
            coins: coins / copies,
        };
    }

    /**
     * The action's bonus drops with those its upgrade chain rolls added in, one line per item.
     * @param {Object|null} bonusRevenue - The action's own, from calculateBonusRevenue
     * @param {Array<Object>|undefined} chainDrops - Per craft of the action, from {@link planCraft}
     * @param {number} actionsPerHour - The action's rate before efficiency
     * @returns {Object|null} Bonus revenue in the same shape
     */
    addChainDrops(bonusRevenue, chainDrops, actionsPerHour) {
        if (!bonusRevenue || !chainDrops?.length) return bonusRevenue;
        const total = { ...bonusRevenue, bonusDrops: [...(bonusRevenue.bonusDrops || [])] };
        for (const chainDrop of chainDrops) {
            const drop = {
                ...chainDrop,
                dropsPerHour: chainDrop.dropsPerAction * actionsPerHour,
                revenuePerHour: chainDrop.revenuePerAction * actionsPerHour,
            };
            const index = total.bonusDrops.findIndex(
                ({ itemHrid, type }) => itemHrid === drop.itemHrid && type === drop.type
            );
            if (index < 0) {
                total.bonusDrops.push(drop);
            } else {
                const own = total.bonusDrops[index];
                total.bonusDrops[index] = {
                    ...own,
                    ...Object.fromEntries(DROP_AMOUNT_FIELDS.map((key) => [key, own[key] + drop[key]])),
                };
            }
            total.totalBonusRevenue += drop.revenuePerHour;
            if (drop.taxExempt) total.taxExemptBonusRevenue += drop.revenuePerHour;
            if (drop.missingPrice || (drop.partialPrice && drop.dropsPerHour > 0)) total.hasMissingPrices = true;
        }
        return total;
    }

    /**
     * Expected sale price of an upgrade craft's output when its input was enhanced.
     *
     * The craft carries part of the input's level over (see `upgrade-enhancement.js`): a whole
     * target level is one price, a fractional one is a mix of the floor and ceil levels weighted by
     * the chance of the extra level. A level nobody lists falls back to the floor level's price, as
     * Milkonomy does, rather than counting the output as worthless.
     *
     * @param {string} itemHrid - The output item
     * @param {number} inputLevel - Enhancement level of the consumed upgrade item
     * @param {Object} actionDetails - The recipe (`retainAllEnhancement` selects full carry-over)
     * @param {Function} getCachedPrice - Price lookup
     * @returns {number|null} Expected price, null when the floor level has no price
     */
    expectedUpgradeOutputPrice(itemHrid, inputLevel, actionDetails, getCachedPrice) {
        const levels = upgradeOutputLevels(inputLevel, { retainAll: Boolean(actionDetails.retainAllEnhancement) });
        const priceAt = (enhancementLevel) =>
            getCachedPrice(itemHrid, { context: 'profit', side: 'sell', enhancementLevel });

        const floorPrice = priceAt(levels[0].level);
        if (floorPrice === null || floorPrice === undefined) return null;

        let expected = 0;
        for (const { level, weight } of levels) {
            const price = level === levels[0].level ? floorPrice : priceAt(level);
            expected += weight * (price > 0 ? price : floorPrice);
        }
        return expected;
    }

    /**
     * Estimate an item's value from the cost of its crafting inputs.
     * Used as a fallback when the item has no market listing (e.g. refined items).
     * @param {string} itemHrid - Item HRID to estimate
     * @param {Function} getCachedPrice - Price lookup function
     * @param {string} [actionHrid] - Recipe used for this profit calculation
     * @returns {number} Estimated price (0 if no producer or a required input lacks a price)
     */
    calculateCraftingCostFallback(itemHrid, getCachedPrice, actionHrid) {
        const producers = findProducingActions(itemHrid, { actionDetailMap: this.getActionDetailMap() });
        const producer =
            (actionHrid && producers.find((candidate) => candidate.actionHrid === actionHrid)) || producers[0];
        if (!producer) return 0;
        const { action, output } = producer;
        let totalCost = 0;
        const priceOf = (hrid) =>
            hrid === '/items/coin' ? 1 : getCachedPrice(hrid, { context: 'profit', side: 'buy' });
        if (action.upgradeItemHrid) {
            const price = priceOf(action.upgradeItemHrid);
            if (price === null || price === undefined) return 0;
            totalCost += price;
        }
        for (const input of action.inputItems || []) {
            const price = priceOf(input.itemHrid);
            if (price === null || price === undefined) return 0;
            totalCost += price * (input.count || 1);
        }
        return totalCost / (output.count || 1);
    }

    /**
     * Find the action that produces a given item.
     *
     * Most items have exactly one recipe and this is a lookup. Some have two —
     * the same output from different inputs — and then "the action that produces
     * it" is not a well-formed question, so the contract is:
     *
     * 1. **The caller says which.** Anything that started from an action (the
     *    production-profit calculator, the action panel) passes `actionHrid`, and
     *    that recipe is the answer. This is the case the bug was about: the
     *    planner files each margin against the action it asked for, and the
     *    lookup used to hand back the *first* recipe in the map, so one action's
     *    gold-per-hour could be filed under a different action's hrid.
     * 2. **Otherwise, the best margin.** A caller that started from an item —
     *    a marketplace tooltip, the sort — is asking "what is this worth to
     *    make", and the answer a player cares about is the recipe they would
     *    actually use. The margin is estimated per action from prices alone
     *    (output revenue minus inputs), which is enough to rank two recipes and
     *    costs nothing when there is only one.
     *
     * @param {string} itemHrid - Item HRID
     * @param {Object} [options] - Options
     * @param {string} [options.actionHrid] - The recipe the calculation is about
     * @param {Object|null} [options.recipe=null] - The action detail itself, when it is not the game's current one
     * @returns {Object|null} Action output data, plus `candidateActionHrids`, or null
     */
    findProductionAction(itemHrid, { actionHrid: wantedActionHrid, recipe = null } = {}) {
        if (recipe) {
            const output = recipe.outputItems?.find((row) => row.itemHrid === itemHrid);
            return output ? { actionHrid: recipe.hrid, ...output, candidateActionHrids: [recipe.hrid] } : null;
        }

        // Every action that produces this item, in map order, from the shared
        // reverse index (rebuilt only when the action map itself is replaced)
        const candidates = findProducingActions(itemHrid, { actionDetailMap: this.getActionDetailMap() });

        if (candidates.length === 0) {
            return null;
        }

        const candidateActionHrids = candidates.map((candidate) => candidate.actionHrid);

        // The caller named the recipe: that is the answer, whatever it is worth.
        // A name that does not produce this item is ignored rather than obeyed —
        // returning nothing for an item that is plainly craftable would be worse
        // than falling back to the ranking.
        const named = wantedActionHrid && candidates.find((candidate) => candidate.actionHrid === wantedActionHrid);
        const chosen = named || (candidates.length === 1 ? candidates[0] : this.bestMarginCandidate(candidates));

        return {
            actionHrid: chosen.actionHrid,
            ...chosen.output,
            candidateActionHrids,
        };
    }

    /**
     * Of several recipes for the same item, the one with the widest margin.
     *
     * A price-only estimate: what one action's output sells for, less what its
     * inputs cost. No efficiency, no teas, no bonus drops — those scale both
     * sides of a comparison between two recipes for the same output, and the
     * full calculation cannot be used to choose between recipes because it is
     * the thing being chosen *for*. An unpriceable input makes a recipe look
     * free, so it loses rather than winning: a cost that cannot be read is not a
     * cost of zero.
     *
     * @param {Array<{actionHrid: string, action: Object, output: Object}>} candidates - Recipes
     * @returns {Object} The winner; the first candidate on a tie, so the answer is stable
     */
    bestMarginCandidate(candidates) {
        const priceOf = (hrid) => {
            if (hrid === '/items/coin') return { price: 1, missing: false };
            const resolved = resolveItemPrice(hrid, { context: 'profit', side: 'buy' });
            // A lower-bound craft cost would inflate the margin, so it ranks like an unpriced input
            return { price: resolved?.price || 0, missing: Boolean(resolved?.missing) || Boolean(resolved?.partial) };
        };

        let best = candidates[0];
        let bestMargin = -Infinity;

        for (const candidate of candidates) {
            const { action, output } = candidate;
            const sold = resolveItemPrice(output.itemHrid, { context: 'profit', side: 'sell' });
            let margin = (sold?.price || 0) * (output.count || 1);
            let unpriceable = Boolean(sold?.missing);

            if (action.upgradeItemHrid) {
                const upgrade = priceOf(action.upgradeItemHrid);
                margin -= upgrade.price;
                unpriceable = unpriceable || upgrade.missing;
            }
            for (const input of action.inputItems || []) {
                const cost = priceOf(input.itemHrid);
                margin -= cost.price * (input.count || 1);
                unpriceable = unpriceable || cost.missing;
            }

            // Ranked below every recipe that could be costed, but still ranked,
            // so an item whose recipes are all unpriceable still resolves to one
            const score = unpriceable ? -Infinity : margin;
            if (score > bestMargin) {
                bestMargin = score;
                best = candidate;
            }
        }

        return best;
    }

    /**
     * Calculate material costs for an action
     * @param {Object} actionDetails - Action details from game data
     * @param {number} artisanBonus - Artisan material reduction (0 to 1, e.g., 0.112 for 11.2% reduction)
     * @param {Object} [options]
     * @param {number} [options.upgradeItemLevel=0] - Enhancement level of the upgrade item, priced
     *   at that level's market price (an enhanced copy has no crafting-cost shortcut)
     * @param {Object|null} [options.upgradeCraft=null] - From {@link upgradeCraftPlan}, when the upgrade item is
     *   crafted: its line is then the crafting's materials. What the crafting yields is income, never in this line
     * @param {{type: string, bonus: number}|null} [options.artisan=null] - The setup's Artisan reduction, for a
     *   material only its craft cost prices; the character's own when left out
     * @returns {Array} Array of material cost objects
     */
    calculateMaterialCosts(
        actionDetails,
        artisanBonus = 0,
        { upgradeItemLevel = 0, upgradeCraft = null, artisan = null } = {}
    ) {
        const costs = [];

        // Check for upgrade item (e.g., Crimson Bulwark → Rainbow Bulwark)
        if (actionDetails.upgradeItemHrid) {
            const itemDetails = dataManager.getItemDetails(actionDetails.upgradeItemHrid);

            if (itemDetails) {
                let resolved;
                if (actionDetails.upgradeItemHrid === '/items/coin') {
                    resolved = { price: 1, custom: false, missing: false };
                } else if (upgradeCraft) {
                    resolved = {
                        price: upgradeCraft.cost,
                        custom: false,
                        missing: false,
                        estimated: true,
                        ...(upgradeCraft.partial ? { partial: true } : {}),
                    };
                } else {
                    resolved = resolveItemPrice(actionDetails.upgradeItemHrid, {
                        context: 'profit',
                        side: 'buy',
                        enhancementLevel: upgradeItemLevel,
                        artisan,
                    });
                }

                // Upgrade items are NOT affected by Artisan Tea (only regular inputItems are)
                const reducedAmount = 1;

                costs.push({
                    itemHrid: actionDetails.upgradeItemHrid,
                    itemName: itemDetails.name,
                    baseAmount: 1,
                    amount: reducedAmount,
                    askPrice: resolved.price ?? 0,
                    totalCost: (resolved.price ?? 0) * reducedAmount,
                    missingPrice: Boolean(resolved.missing) || Boolean(resolved.partial),
                    estimatedPrice: Boolean(resolved.estimated),
                    customPrice: resolved.custom,
                    isUpgradeItem: true,
                    isCrafted: Boolean(upgradeCraft),
                });
            }
        }

        // Process regular input items
        if (actionDetails.inputItems && actionDetails.inputItems.length > 0) {
            for (const input of actionDetails.inputItems) {
                const itemDetails = dataManager.getItemDetails(input.itemHrid);

                if (!itemDetails) {
                    continue;
                }

                // Use 'count' field (not 'amount')
                const baseAmount = input.count || input.amount || 1;

                // Apply artisan reduction
                const reducedAmount = baseAmount * (1 - artisanBonus);

                let resolved;
                if (input.itemHrid === '/items/coin') {
                    resolved = { price: 1, custom: false, missing: false };
                } else {
                    resolved = resolveItemPrice(input.itemHrid, { context: 'profit', side: 'buy', artisan });
                }

                costs.push({
                    itemHrid: input.itemHrid,
                    itemName: itemDetails.name,
                    baseAmount: baseAmount,
                    amount: reducedAmount,
                    askPrice: resolved.price ?? 0,
                    totalCost: (resolved.price ?? 0) * reducedAmount,
                    missingPrice: Boolean(resolved.missing) || Boolean(resolved.partial),
                    estimatedPrice: Boolean(resolved.estimated),
                    customPrice: resolved.custom,
                });
            }
        }

        return costs;
    }

    /**
     * Get character skill level for a skill type
     * @param {Array} skills - Character skills array
     * @param {string} skillType - Skill type HRID (e.g., "/action_types/cheesesmithing")
     * @returns {number} Skill level
     */
    getSkillLevel(skills, skillType) {
        // The game's special actions (party ready) have no skill: nothing to look up, nothing to report
        if (skillType === '/action_types/special') return 1;
        // Map action type to skill HRID
        // e.g., "/action_types/cheesesmithing" -> "/skills/cheesesmithing"
        const skillHrid = skillType.replace('/action_types/', '/skills/');

        const skill = skills.find((s) => s.skillHrid === skillHrid);
        if (!skill) {
            console.error(`[ProfitCalculator] Skill not found: ${skillHrid}`);
        }
        return skill?.level || 1;
    }

    /**
     * Calculate community buff bonus for production efficiency
     * @param {number} buffLevel - Community buff level (0-20)
     * @param {string} actionTypeHrid - Action type to check if buff applies
     * @returns {number} Efficiency bonus percentage
     */
    calculateCommunityBuffBonus(buffLevel, actionTypeHrid) {
        return getCommunityProductionEfficiency(actionTypeHrid, { level: buffLevel });
    }
}

const profitCalculator = new ProfitCalculator();

export default profitCalculator;
