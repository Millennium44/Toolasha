/**
 * The join between the game and the planner.
 *
 * `goal-planner.js` decides what to do in what order and knows nothing about
 * where numbers come from. This module is the other half: it asks the
 * calculators Toolasha already has, and hands the answers over as plain data
 * and a handful of synchronous lookups.
 *
 * ## Nothing here does arithmetic that lives somewhere else
 *
 * Every figure is somebody else's:
 *
 * - gold per hour — `gathering-profit.js` / `production-profit.js`, the same
 *   calculators behind the action panel's profit line; `alchemy-rankings.js`,
 *   which is the loop behind the Best Items table; and the last all-zones
 *   simulation, by way of `combat-rates.js`
 * - experience per hour — `experience-calculator.js`, the one the skill tiles use
 * - buy versus craft — `crafting-plan-calculator.js`
 * - an enhancement run — `tooltip-enhancement.js`'s path optimiser, over the
 *   Markov chain in `utils/enhancement-calculator.js`
 * - house upgrades — `utils/house-cost-calculator.js`
 *
 * A planner that re-derived any of them would be a second opinion, and two
 * numbers for the same question is worse than one. The only arithmetic written
 * here is enhancing experience per hour, which exists in the codebase only
 * inside the XPH panel's private helper — so the *composition* is repeated
 * (`calculateEnhancement` → visit counts → `calculateSuccessXP`), never the
 * formulas.
 *
 * ## Rates are precomputed, lookups are not
 *
 * Ranking every action the character can do means running the profit
 * calculators a few hundred times, which is a refresh, not a render. So that
 * work happens once in {@link buildPlannerContext} and the result rides on the
 * context as an array. The per-item lookups — a price, a recipe, an enhancement
 * run — are cheap and lazy, and memoised for the life of one context so a plan
 * with three steps against the same item asks once.
 */

import { craftPlanEligibility } from '../../utils/craft-start-eligibility.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { calculateGatheringProfit } from '../actions/gathering-profit.js';
import { calculateProductionProfit } from '../actions/production-profit.js';
import { alchemyGoldRatesSliced } from '../alchemy/alchemy-rankings.js';
import { loadCombatRates } from './combat-rates.js';
import {
    anyVolumeMeasured,
    applyLiquidityLimits,
    boundRates,
    needsVolumeLookup,
    volumeCooldownMs,
    volumeSource,
    liquidityShare,
} from './market-liquidity.js';
import { cannotBuy, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { computeBestCraftingPlan } from '../crafting-plan/crafting-plan-calculator.js';
import { leafSource } from '../crafting-plan/leaf-source.js';
import { getShopCoinCost } from '../../utils/game-lookups.js';
import { calculateEnhancementPath, getCheapestProtectionPrice } from '../enhancement/tooltip-enhancement.js';
import { calculateSuccessXP, calculateFailureXP } from '../enhancement/enhancement-xp.js';
import { enhancementParamsFor, describeEnhancementSource } from '../enhancement/enhancement-params-source.js';
import * as houseCostCalculator from '../../utils/house-cost-calculator.js';
import { blessedMirrorChance, calculateEnhancement, mirrorLandingOdds } from '../../utils/enhancement-calculator.js';
import { calculateExpPerHour, includeUpgradeCrafts } from '../../utils/experience-calculator.js';
import { GATHERING_TYPES, PRODUCTION_TYPES } from '../../utils/profit-constants.js';
import { calculatePriceAfterTax, calculateDrinksPerHour } from '../../utils/profit-helpers.js';
import { priceMaterial, priceMirror } from '../../utils/enhancement-input-pricing.js';
import { effectiveInventory, reservationsEnabled, shortfallNote } from '../../utils/inventory-reservations.js';
import { planGoals, RESERVATION_OWNER_PREFIX } from './goal-planner.js';
import { pricingInputs } from './pricing-inputs.js';
import { calculateEfficiencyMultiplier, canStartAction } from '../../utils/efficiency.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { getDrinkConcentration, parseActionLevelBonus, parseTeaSkillLevelBonus } from '../../utils/tea-parser.js';
import { resolveBeltHrid } from '../../utils/talisman-belt-aliases.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';

const COIN_HRID = '/items/coin';
const MIRROR_HRID = '/items/philosophers_mirror';
const INVENTORY_LOCATION = '/item_locations/inventory';
const ENHANCING_SKILL = '/skills/enhancing';

/** The enhancement run length the enhancing XP rate is quoted for */
const ENHANCING_XP_TARGET_LEVEL = 5;
/** How long pricing may run before the page gets a frame */
const PRICING_SLICE_MS = 12;
/** How often a pricing is made again because something it reads moved while it ran */
const MAX_PRICING_REDOS = 2;
/**
 * How many rates are looked up on the market before the plans are read again. The history pool is asked five times a
 * second, so a batch is a second or two: small enough that a rate the plans turn out not to need is rarely asked for.
 */
const VOLUME_BATCH = 6;
/** How far a batch grows while the pool knows nothing: the history cache still holds what one batch asked */
const VOLUME_BATCH_MAX = 48;
/** What bounded rates were worked out under: the history pool, and the share of its volume one seller takes */
const volumeBasis = () => `${volumeSource()}|${liquidityShare()}`;
/** How many held items the enhancing XP rate ranks, highest item level first */
const ENHANCING_XP_CANDIDATES = 25;

/**
 * A pause for the page inside a long pricing loop: called between items, it hands back nothing until the slice is
 * used up, then a promise to wait for.
 *
 * What the loop reads is the character's, so a switch during a pause abandons the pricing: carrying on would fold
 * the arriving character's levels and gear into the departing one's figures.
 *
 * @returns {() => Promise<void>|null} Call between items; await what it returns, if anything
 */
function pricingBreather() {
    const owner = dataManager.getCurrentCharacterId?.() ?? null;
    let sliceStart = performance.now();
    const pause = async () => {
        await yieldToBrowser();
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) throw new CharacterChangedError();
        sliceStart = performance.now();
    };
    return () => (performance.now() - sliceStart > PRICING_SLICE_MS ? pause() : null);
}

/**
 * Run a pricing, and run it again when what it reads was not the same at its end as at its start. Bounded, since
 * prices can move faster than a pricing runs; the last one is then what there is.
 *
 * @param {() => Promise<*>} price - One whole pricing, reading everything afresh
 * @param {() => boolean} [gone] - Whether the answer is no longer wanted
 * @returns {Promise<*>} Its answer
 */
async function onSteadyInputs(price, gone = () => false) {
    const owner = dataManager.getCurrentCharacterId?.() ?? null;
    for (let redone = 0; ; redone += 1) {
        const inputs = pricingInputs();
        const answer = await price();
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) throw new CharacterChangedError();
        if (redone >= MAX_PRICING_REDOS || gone() || pricingInputs() === inputs) return answer;
    }
}

/** Thrown out of a pricing whose character left while it ran */
class CharacterChangedError extends Error {
    constructor() {
        super('The character changed while the goals were being priced');
    }
}

/**
 * Coins in hand.
 *
 * Only the inventory copy: coins also appear against market listings, and money
 * committed to a buy order cannot be spent on the next step of a plan.
 *
 * @returns {number} Coins
 */
export function coinsHeld() {
    const items = dataManager.getInventory();
    if (!Array.isArray(items)) return 0;
    const coin = items.find((item) => item.itemHrid === COIN_HRID && item.itemLocationHrid === INVENTORY_LOCATION);
    return coin?.count || 0;
}

/**
 * How many unenhanced copies of an item are in the bag.
 * @param {string} itemHrid - The item
 * @returns {number} Count
 */
function heldCount(itemHrid) {
    const items = dataManager.getInventory();
    if (!Array.isArray(items)) return 0;
    let total = 0;
    for (const item of items) {
        if (item.itemHrid !== itemHrid) continue;
        if (item.itemLocationHrid !== INVENTORY_LOCATION) continue;
        if (item.enhancementLevel) continue;
        total += item.count || 0;
    }
    return total;
}

/**
 * Whose reservations are a goal's own.
 * @param {string|null} [goalId] - The goal asking
 * @param {Array<string>} [sharers] - Goals doing the same work
 * @returns {string|Array<string>|null} For `excludeOwner`
 */
function goalOwners(goalId, sharers = []) {
    if (!goalId) return null;
    const owner = `${RESERVATION_OWNER_PREFIX}${goalId}`;
    return sharers.length ? [owner, ...sharers.map((id) => `${RESERVATION_OWNER_PREFIX}${id}`)] : owner;
}

/**
 * How many of an item one goal may actually plan against.
 *
 * The bag, less what every OTHER goal, crafting plan or open panel has claimed
 * of it — see `utils/inventory-reservations.js`. Never less what this goal
 * itself claimed, or a goal would subtract its own claim from its own stock and
 * report a shortfall that grows on every replan.
 *
 * With the reservation ledger switched off this is {@link heldCount} exactly,
 * which is what it has always been.
 *
 * @param {string} itemHrid - The item
 * @param {string|null} [goalId] - The goal asking; its own claim is not deducted
 * @param {Array<string>} [sharers] - Goals doing the same work (another level of the same skill or room), whose
 *   claims are not deducted either
 * @returns {number} Count
 */
function availableCount(itemHrid, goalId = null, sharers = []) {
    return effectiveInventory(itemHrid, 0, {
        excludeOwner: goalOwners(goalId, sharers),
        held: heldCount(itemHrid),
    });
}

/**
 * The best copy of an item the character has, anywhere.
 *
 * Equipped counts: a plan for "own Sinister Cape +10" is finished when the cape
 * is on your back, not when a second one is in the bag.
 *
 * @param {string} itemHrid - The item
 * @returns {number} Highest enhancement level owned, or -1 when there is none
 */
function bestOwnedLevel(itemHrid) {
    let best = -1;

    const items = dataManager.getInventory();
    if (Array.isArray(items)) {
        for (const item of items) {
            if (item.itemHrid !== itemHrid) continue;
            if (!(item.count > 0)) continue;
            best = Math.max(best, item.enhancementLevel || 0);
        }
    }

    const equipment = dataManager.getEquipment();
    if (equipment) {
        for (const item of equipment.values()) {
            if (item?.itemHrid !== itemHrid) continue;
            best = Math.max(best, item.enhancementLevel || 0);
        }
    }

    return best;
}

/**
 * How many copies of an item at one enhancement level are worn.
 * @param {string} itemHrid - The item
 * @param {number} [level=0] - Enhancement level
 * @returns {number} Equipped copies at that level
 */
function wornCount(itemHrid, level = 0) {
    const equipment = dataManager.getEquipment();
    if (!equipment) return 0;
    let count = 0;
    for (const item of equipment.values()) {
        if (item?.itemHrid === itemHrid && (item.enhancementLevel || 0) === level) count += 1;
    }
    return count;
}

/**
 * A skill's level and experience.
 * @param {string} skillHrid - The skill
 * @returns {{level: number, experience: number}} Its state, or level 1 when unknown
 */
function skillState(skillHrid) {
    const skill = (dataManager.getSkills() || []).find((entry) => entry.skillHrid === skillHrid);
    return { level: skill?.level ?? 1, experience: skill?.experience ?? 0 };
}

/**
 * Title-case a skill or room hrid, for anything the game has not named.
 * @param {string} hrid - An hrid
 * @returns {string} A readable name
 */
function humanise(hrid) {
    return String(hrid || '')
        .split('/')
        .pop()
        .split('_')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
}

/**
 * What the game calls the things goals are about. Needs no pricing, so a goal can be named before its first plan;
 * the planning context carries the same lookups.
 */
export const goalNames = Object.freeze({
    itemName: (itemHrid) =>
        dataManager.getItemDetails(resolveBeltHrid(itemHrid, dataManager.getInitClientData()?.itemDetailMap))?.name ||
        humanise(itemHrid),
    skillName: (skillHrid) => humanise(skillHrid),
    houseRoomName: (roomHrid) =>
        dataManager.getInitClientData()?.houseRoomDetailMap?.[roomHrid]?.name || humanise(roomHrid),
});

/**
 * What a rate says when nothing limits how long it can be run.
 *
 * Frozen and shared: it is the same statement on every gathering, production
 * and combat rate, and a per-rate copy is weight for nothing.
 */
const UNBOUNDED = Object.freeze({ unbounded: true });

/**
 * Whether a profit figure had to guess at what the action costs.
 *
 * Only the cost side. A missing *output* price makes a profit understated,
 * which is a conservative error and still a usable ranking; a missing *input*
 * price makes it overstated without limit, because the calculators bill an
 * unpriceable material at nothing.
 *
 * @param {Object} profit - A result from the gathering or production calculator
 * @returns {boolean} Whether something it consumes could not be priced
 */
function costSideIncomplete(profit) {
    if ((profit?.materialCosts || []).some((material) => material?.missingPrice)) return true;
    if ((profit?.teaCosts || []).some((tea) => tea?.missingPrice)) return true;
    if ((profit?.drinkCosts || []).some((drink) => drink?.missingPrice)) return true;
    return false;
}

/**
 * Whether a production profit valued its output at a craft-cost estimate because nothing quotes it.
 *
 * That estimate is the recipe's full input cost, while the margin bills the Artisan-reduced inputs and
 * gets Gourmet copies for nothing, so the difference reads as a profit nobody can sell for. Unlike an
 * output priced at nothing (understated, conservative), this one is overstated.
 *
 * @param {Object} profit - A result from the production calculator
 * @returns {boolean} Whether the output's value is an estimate rather than a price
 */
function outputSideEstimated(profit) {
    return profit?.outputPriceEstimated === true;
}

/**
 * What a gathering method puts on the market each hour.
 *
 * The drop table, less the raw items Processing Tea turns into their processed
 * item, plus that processed item — the sell-through check has to ask about the
 * Cheese a Processing run actually makes, not about Milk it no longer has.
 *
 * @param {Object} profit - A result from `calculateGatheringProfit`
 * @returns {Array<{itemHrid: string, name: string|null, unitsPerHour: number}>}
 */
export function gatheringSells(profit) {
    const byItem = new Map();
    const add = (itemHrid, name, units) => {
        if (!itemHrid || !Number.isFinite(units)) return;
        const line = byItem.get(itemHrid) || { itemHrid, name: name || null, unitsPerHour: 0 };
        line.unitsPerHour += units;
        byItem.set(itemHrid, line);
    };
    for (const output of profit?.baseOutputs || []) add(output?.itemHrid, output?.name, output?.itemsPerHour);
    for (const conversion of profit?.processingConversions || []) {
        add(conversion?.rawItemHrid, conversion?.rawItem, -(conversion?.rawConsumedPerHour || 0));
        add(conversion?.processedItemHrid, conversion?.processedItem, conversion?.conversionsPerHour || 0);
    }
    return [...byItem.values()].filter((line) => line.unitsPerHour > 0);
}

/**
 * The level bonuses the drinks that will actually buff an action give it: a skill-level
 * bonus (raises the level) and, for production skills, an Action Level bonus
 * (Artisan Tea — raises the requirement). They are different numbers and
 * `canStartAction` treats them differently, so they travel separately.
 *
 *
 * The drinks and gear come from `resolveActionContext`, the same resolution the
 * profit and experience calculators use: a tea that is slotted but out of stock
 * neither lifts the level nor raises the requirement, and a saved loadout's
 * drinks count the way they do everywhere else.
 *
 * @param {Object} action - The action detail
 * @param {Object} itemDetailMap - Item details, for reading the drinks
 * @returns {{teaSkillLevelBonus: number, actionLevelBonus: number}}
 */
function startBonuses(action, itemDetailMap) {
    const { equipment, drinks: activeDrinks } = resolveActionContext(action.type);
    const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);
    const teaSkillLevelBonus = parseTeaSkillLevelBonus(action.type, activeDrinks, itemDetailMap, drinkConcentration);
    // Action Level teas (Artisan Tea) only exist for production skills — see
    // profit-constants.js's PRODUCTION_TYPES/GATHERING_TYPES split.
    const actionLevelBonus = PRODUCTION_TYPES.includes(action.type)
        ? parseActionLevelBonus(activeDrinks, itemDetailMap, drinkConcentration)
        : 0;
    return { teaSkillLevelBonus, actionLevelBonus };
}

/**
 * {@link startBonuses}, worked out once per action type: it depends on nothing else about the action, and finding a
 * saved loadout's gear walks the bag. For one synchronous loop only, since nothing refreshes it.
 *
 * @param {Object} itemDetailMap - Item details, for reading the drinks
 * @returns {(action: Object) => {teaSkillLevelBonus: number, actionLevelBonus: number}}
 */
function startBonusesByType(itemDetailMap) {
    const byType = new Map();
    return (action) => {
        if (!byType.has(action.type)) byType.set(action.type, startBonuses(action, itemDetailMap));
        return byType.get(action.type);
    };
}

/**
 * What starting a production action costs: one action's materials, as the
 * calculator reports them (Artisan-adjusted, priced at ask, no credit for what
 * is already in the bag). Gathering consumes nothing. Shared by the money-making
 * ranking and the XP rates so the two cannot disagree about who can start.
 *
 * @param {Object|null} profit - A production profit result
 * @returns {number} Coins, never negative
 */
function productionUpfrontCost(profit) {
    return Math.max(0, Number(profit?.totalMaterialCost) || 0);
}

/**
 * The part of an action's hourly margin that is a per-hour drink or tea bill.
 * It is charged by the hour, so it is costed by the duration of a climb, not by
 * the completions in it.
 *
 * @param {Object|null} profit - A profit calculator result
 * @returns {number} Gold per hour (positive), 0 when the result reports none
 */
function trainingDrinkCostOf(profit) {
    // Gathering reports drinkCostPerHour, production totalTeaCostPerHour; both are a positive
    // per-HOUR cost already subtracted inside profitPerHour. A result with neither field gives 0,
    // so its whole margin is costed per completion, as before this split.
    const cost = Number(profit?.drinkCostPerHour ?? profit?.totalTeaCostPerHour);
    return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

/**
 * The signed hourly margin of an action, for costing the XP it trains.
 *
 * Null when it cannot be trusted: no result, a non-finite margin, a cost
 * side with an item that has no market listing (that margin treats the item as
 * free, and a cost that cannot be read is not a cost of zero), or an output
 * valued at a craft-cost estimate (see {@link outputSideEstimated}).
 *
 * @param {Object|null} profit - A profit calculator result
 * @returns {number|null} Gold per hour, negative for a loss, or null if unknown
 */
function trainingMarginOf(profit) {
    const margin = profit?.profitPerHour;
    if (typeof margin !== 'number' || !Number.isFinite(margin)) return null;
    return costSideIncomplete(profit) || outputSideEstimated(profit) ? null : margin;
}

/**
 * What a gathering method sells each hour, with what each line is worth before tax: the drop table
 * less the raw items Processing turns into their processed item, plus that processed item. The same
 * lines (and units) as {@link gatheringSells}, with the price the calculator valued them at.
 *
 * @param {Object|null} profit - A result from `calculateGatheringProfit`
 * @returns {Array<{itemHrid: string, name: string|null, unitsPerHour: number, grossPerHour: number}>}
 */
function gatheringSaleLines(profit) {
    const byItem = new Map();
    const add = (itemHrid, name, units, price) => {
        const value = units * price;
        if (!itemHrid || !Number.isFinite(units) || !Number.isFinite(value)) return;
        const line = byItem.get(itemHrid) || { itemHrid, name: name || null, unitsPerHour: 0, grossPerHour: 0 };
        line.unitsPerHour += units;
        line.grossPerHour += value;
        byItem.set(itemHrid, line);
    };
    for (const output of profit?.baseOutputs || []) {
        add(output?.itemHrid, output?.name, output?.itemsPerHour, Number(output?.priceEach) || 0);
    }
    for (const conversion of profit?.processingConversions || []) {
        const consumed = -(conversion?.rawConsumedPerHour || 0);
        add(conversion?.rawItemHrid, conversion?.rawItem, consumed, Number(conversion?.rawPriceEach) || 0);
        add(
            conversion?.processedItemHrid,
            conversion?.processedItem,
            conversion?.conversionsPerHour || 0,
            Number(conversion?.processedPriceEach) || 0
        );
    }
    return [...byItem.values()].filter((line) => line.unitsPerHour > 0);
}

/**
 * What a production method sells each hour: its main item, with what that is worth before tax. Bonus
 * drops are in the margin's tax but not listed here, so they are never throttled.
 *
 * @param {Object|null} profit - A result from `calculateProductionProfit`
 * @returns {Array<{itemHrid: string, name: string|null, unitsPerHour: number, grossPerHour: number}>}
 */
function productionSaleLines(profit) {
    return profit?.itemHrid
        ? [
              {
                  itemHrid: profit.itemHrid,
                  name: profit.itemName || null,
                  unitsPerHour: Number(profit.totalItemsPerHour) || 0,
                  // The main item alone: bonus drops are in marketTax but not here
                  grossPerHour: Number(profit.revenuePerHour) || 0,
              },
          ]
        : [];
}

/**
 * Remember what a trained action sells, output by output, for {@link boundTrainingMargins}.
 *
 * Each output carries its own net proceeds: units per hour times the price the calculator used,
 * less the market tax by the calculator's rule (untaxed when it excluded the sell tax, which also
 * covers Iron Cow). Revenue outside these outputs (bonus drops, Gourmet extras) is not listed, so
 * the earning path's `sells` and this one throttle the same things.
 *
 * @param {Array<Object>} sales - Accumulator
 * @param {string} actionHrid - The action
 * @param {Object|null} profit - Its profit calculator result
 * @param {Array<{itemHrid: string, name: string|null, unitsPerHour: number, grossPerHour: number}>} lines - What
 *   one hour puts on the market, with its pre-tax value
 */
function noteTrainingSales(sales, actionHrid, profit, lines) {
    if (trainingMarginOf(profit) === null) return;
    // Net per unit, as the game pays it (floor(price * 0.96) a unit): a line's units at its one price
    const netOf = (line) =>
        profit.excludeSellTax || !(line.unitsPerHour > 0)
            ? line.grossPerHour
            : line.unitsPerHour * calculatePriceAfterTax(line.grossPerHour / line.unitsPerHour);
    const outputs = lines
        .map((line) => ({
            itemHrid: line.itemHrid,
            name: line.name,
            unitsPerHour: line.unitsPerHour,
            proceeds: netOf(line),
        }))
        .filter((output) => output.proceeds > 0 && output.unitsPerHour > 0);
    if (outputs.length) sales.push({ actionHrid, outputs });
}

/**
 * Hold each training margin to what the market can absorb.
 *
 * Each output is bounded on its own, through `applyLiquidityLimits` (the bound an earning rate
 * gets), and its unsold share comes out of the margin. This differs from the earning path on
 * purpose. Earning applies the slowest-selling output's throttle to the whole rate, because
 * steady income is limited by its worst product. Training runs at full speed whatever sells, so a
 * thin cheese book does not stop the milk from selling; cutting milk with it would understate
 * the margin. Not `margin * throttle` either: a loss-making craft would shrink toward zero and
 * read better. Costs stay (the action still runs); only the proceeds of units the book cannot
 * absorb go. An output with no volume measurement is not throttled, as for an earning rate.
 *
 * @param {Array<{actionHrid: string, outputs: Array<Object>}>} sales - From {@link noteTrainingSales}
 * @param {Map<string, number|null>} trainingMargin - Edited in place
 * @param {Map<string, {proceedsPerHour: number, capPerHour: number}>} trainingSaleCap - Filled for each
 *   action the book limits: the uncapped proceeds of the outputs it limits and what the market absorbs of
 *   them, both per hour (an output that sells freely is in neither)
 * @param {Function} [onProgress] - Told how far the volume lookups have got, see `applyLiquidityLimits`
 * @returns {Promise<void>}
 */
async function boundTrainingMargins(sales, trainingMargin, trainingSaleCap, onProgress) {
    if (!sales.length) return;
    try {
        const pseudo = [];
        for (const sale of sales) {
            for (const output of sale.outputs) {
                pseudo.push({
                    actionHrid: `${sale.actionHrid}|${output.itemHrid}`,
                    goldPerHour: output.proceeds,
                    sells: [{ itemHrid: output.itemHrid, name: output.name, unitsPerHour: output.unitsPerHour }],
                });
            }
        }
        const bounded = await applyLiquidityLimits(pseudo, { onProgress });
        const byKey = new Map((bounded?.rates || []).map((rate) => [rate.actionHrid, rate]));
        for (const sale of sales) {
            let unsold = 0;
            // Only the outputs the book limits: one that sells freely has no hourly cap, so a climb that
            // speeds up sells all of it, and counting it here would cap it at its starting pace
            let proceeds = 0;
            for (const output of sale.outputs) {
                const kept = Number(byKey.get(`${sale.actionHrid}|${output.itemHrid}`)?.goldPerHour);
                if (!Number.isFinite(kept) || kept >= output.proceeds) continue;
                proceeds += output.proceeds;
                unsold += output.proceeds - Math.max(0, kept);
            }
            // Volume figures landed for other items but not this one (a refused or cooling-down history
            // pool): its sales were counted at full price, not checked. Said apart from a cap, because
            // another measurement of the same action may later find the cap that this one could not.
            const unmeasured = sale.outputs
                .map((output) => byKey.get(`${sale.actionHrid}|${output.itemHrid}`))
                .find((rate) => (rate?.limits || []).some((limit) => limit.kind === 'unmeasured'));
            const unmeasuredName = unmeasured ? unmeasured.sells?.[0]?.name || unmeasured.sells?.[0]?.itemHrid : null;
            const margin = trainingMargin.get(sale.actionHrid);
            const capped = unsold > 0 && typeof margin === 'number';
            if (capped) trainingMargin.set(sale.actionHrid, margin - unsold);
            if (capped || unmeasuredName) {
                // The hourly cap does not grow when efficiency shortens a climb, so the planner needs it
                // apart from the per-completion margin: see planSkillGoal
                trainingSaleCap.set(sale.actionHrid, {
                    proceedsPerHour: capped ? proceeds : 0,
                    capPerHour: capped ? proceeds - unsold : 0,
                    ...(unmeasuredName ? { unmeasured: unmeasuredName } : {}),
                });
            }
        }
    } catch (error) {
        console.error('[GoalPlanner] Bounding training margins by market volume failed:', error);
    }
}

/**
 * One running count across several volume sweeps that run one after another.
 *
 * Each sweep reports `{done, total}` from zero and `null` when it ends. Forwarded as they come, a second
 * sweep's first report puts the count back to the start, so the status looks as though the first sweep never
 * finished. Here a sweep that ends hands its lookups to the next as a base (the next sweep's total is not known
 * until it starts, so the total grows as it does), and the closing `null` goes out once, from {@link finish}.
 * Nothing is reported when no sweep had anything to look up.
 *
 * @param {Function} [onProgress] - The caller's callback, told `{done, total}` and then `null`
 * @returns {{sweep: Function, finish: Function}} `sweep` is what each sweep is given; `finish` closes the count
 */
function continuousProgress(onProgress) {
    let carried = 0;
    let running = 0;
    let reported = false;
    const tell = (value) => {
        try {
            onProgress(value);
        } catch (error) {
            console.error('[GoalPlanner] A pricing progress callback failed:', error);
        }
    };
    return {
        sweep: (progress) => {
            if (typeof onProgress !== 'function') return;
            if (progress === null) {
                carried += running;
                running = 0;
                return;
            }
            running = progress.total;
            reported = true;
            tell({ done: carried + progress.done, total: carried + progress.total });
        },
        finish: () => {
            if (reported && typeof onProgress === 'function') tell(null);
        },
    };
}

/**
 * Every action the character's levels allow, of a set of types.
 *
 * "Allow" means what the game itself would let you start right now: the base
 * skill level check, plus the character's real currently-active drinks for
 * that action type — including Artisan Tea's Action Level buff, which raises
 * the requirement rather than the level. A production action the bare skill
 * level clears can still be one the currently-worn Artisan Tea blocks, and
 * this must not rank it alongside what can actually be started.
 *
 * @param {Array<string>} types - Action type hrids
 * @returns {Array<{hrid: string, action: Object}>} Actions the character can start
 */
function availableActions(types) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return [];
    const skills = dataManager.getSkills() || [];
    const levels = new Map(skills.map((skill) => [skill.skillHrid, skill.level]));
    const itemDetailMap = gameData.itemDetailMap || {};
    const bonusesOf = startBonusesByType(itemDetailMap);

    const found = [];
    for (const [hrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (!types.includes(action.type)) continue;
        const requirement = action.levelRequirement;
        if (requirement?.skillHrid) {
            const skillLevel = levels.get(requirement.skillHrid) ?? 1;
            const bonuses = bonusesOf(action);
            if (!canStartAction({ requiredLevel: requirement.level || 1, skillLevel, ...bonuses })) {
                continue;
            }
        }
        found.push({ hrid, action });
    }
    return found;
}

/**
 * What every activity the character can do pays per hour.
 *
 * Four sources, ranked against each other on one number:
 *
 * - **gathering and production** — the action profit calculators, over every
 *   action the character's levels allow;
 * - **alchemy** — `alchemy-rankings.js`, which runs the real alchemy profit
 *   calculator over every item each of the three actions applies to. The coin
 *   fee alchemy charges is inside those figures, because the calculator
 *   subtracts it before it reports a profit;
 * - **combat** — the last all-zones simulation, which is a measurement rather
 *   than a live calculation and says its own age in its label.
 *
 * Only the first two are returned as a per-action map. Alchemy quotes many
 * rates against the same three action hrids and combat quotes one per zone, so
 * folding either into a map keyed by action would either clobber entries or
 * pair an experience rate with the gold from a different item.
 *
 * ## Two kinds of rate, and only one of them has a ceiling
 *
 * Gathering, production and combat are marked `unbounded`. Gathering consumes
 * nothing; production and combat pay for their inputs at ask *inside the margin
 * they report*, so the margin is repeatable for as long as the market will sell
 * to you. Alchemy is the exception, and says so for itself — it eats the item
 * it is run on, and {@link alchemyGoldRates} caps each rate at what is in the
 * bag.
 *
 * ## A cost that could not be priced is not a cost of zero
 *
 * A production margin whose material list contains an item with no market
 * listing is computed as though that material were free, which turns a modest
 * craft into an eight-figure hourly income. Those rates are dropped rather than
 * quoted: an unpriceable input makes the *profit* unknown, not large.
 *
 * ## Nothing here has met the market's volume yet
 *
 * Every rate is what its output is worth, not what the book will take. {@link createVolumeBounds} applies that
 * bound afterwards, and only to the rates the plans read: each one costs lookups on a shared pool that is asked five
 * times a second, and bounding all of them took over two minutes.
 *
 * @returns {Promise<{rates: Array<Object>, ironCow: boolean, notes: Array<string>}>}
 *   Rates in provider order, what training each action costs, and anything the panel should say
 */
async function measureGoldRates() {
    const breathe = pricingBreather();
    // An Iron Cow never sells on the market, so how fast an output trades there bounds nothing it earns or
    // trains. Read before the first await: the rates below are this character's
    const ironCow = isIronCowCharacter();
    const rates = [];
    // Signed, and apart from `rates`: the rankings only want what pays, but training
    // an XP skill costs its margin whether that is positive, zero or negative.
    // null = the margin could not be read (no price on something it consumes).
    const trainingMargin = new Map();
    const trainingDrinkCost = new Map();
    const trainingUpfront = new Map();
    // The production results themselves, for the crafts of an upgrade item inside their hours
    const trainingProfit = new Map();
    // What each trained action sells and takes in, so its margin can be held to what the market
    // absorbs the way an earning rate is. Built beside the margin maps, applied after the sweep.
    const trainingSales = [];
    const notes = [];
    let unpriceable = 0;
    let unsellable = 0;

    for (const { hrid, action } of availableActions(GATHERING_TYPES)) {
        const pause = breathe();
        if (pause) await pause;
        try {
            const profit = await calculateGatheringProfit(hrid, { keepSellTax: true });
            trainingMargin.set(hrid, trainingMarginOf(profit));
            trainingDrinkCost.set(hrid, trainingDrinkCostOf(profit));
            trainingUpfront.set(hrid, 0);
            noteTrainingSales(trainingSales, hrid, profit, gatheringSaleLines(profit));
            if (!(profit?.profitPerHour > 0)) continue;
            if (costSideIncomplete(profit)) {
                unpriceable += 1;
                continue;
            }
            rates.push({
                actionHrid: hrid,
                label: action.name || humanise(hrid),
                goldPerHour: profit.profitPerHour,
                kind: 'gathering',
                sustainable: UNBOUNDED,
                // Gathering consumes nothing, so it needs no capital to start;
                // what it sells is its own drop table, after Processing
                upfrontCost: 0,
                sells: gatheringSells(profit),
            });
        } catch (error) {
            console.error(`[GoalPlanner] Costing ${hrid} failed:`, error);
        }
    }

    for (const { hrid, action } of availableActions(PRODUCTION_TYPES)) {
        const pause = breathe();
        if (pause) await pause;
        try {
            const profit = await calculateProductionProfit(hrid, { keepSellTax: true });
            trainingMargin.set(hrid, trainingMarginOf(profit));
            trainingDrinkCost.set(hrid, trainingDrinkCostOf(profit));
            trainingUpfront.set(hrid, productionUpfrontCost(profit));
            trainingProfit.set(hrid, profit);
            noteTrainingSales(trainingSales, hrid, profit, productionSaleLines(profit));
            if (!(profit?.profitPerHour > 0)) continue;
            if (costSideIncomplete(profit)) {
                unpriceable += 1;
                continue;
            }
            if (outputSideEstimated(profit)) {
                unsellable += 1;
                continue;
            }
            rates.push({
                actionHrid: hrid,
                label: action.name || humanise(hrid),
                goldPerHour: profit.profitPerHour,
                kind: 'production',
                sustainable: UNBOUNDED,
                // One action's materials is what it costs to start crafting
                upfrontCost: productionUpfrontCost(profit),
                sells: profit.itemHrid
                    ? [
                          {
                              itemHrid: profit.itemHrid,
                              name: profit.itemName || null,
                              unitsPerHour: Number(profit.totalItemsPerHour) || 0,
                          },
                      ]
                    : [],
            });
        } catch (error) {
            console.error(`[GoalPlanner] Costing ${hrid} failed:`, error);
        }
    }

    if (unpriceable > 0) {
        notes.push(
            `${unpriceable} action${unpriceable === 1 ? '' : 's'} could not be ranked: something they consume ` +
                'has no market listing, and a cost that cannot be read is not a cost of zero.'
        );
    }
    if (unsellable > 0) {
        notes.push(
            `${unsellable} craft${unsellable === 1 ? '' : 's'} could not be ranked: what they make has no market ` +
                'price, and its craft cost is not a price anyone pays for it.'
        );
    }

    try {
        rates.push(...(await alchemyGoldRatesSliced({ priceStamp: marketAPI.lastFetchTimestamp || 0 }, breathe)));
    } catch (error) {
        if (error instanceof CharacterChangedError) throw error;
        console.error('[GoalPlanner] Ranking alchemy failed:', error);
        notes.push('Alchemy could not be ranked — see the console.');
    }

    let combatStatus = null;
    try {
        const combat = await loadCombatRates();
        rates.push(...combat.rates);
        combatStatus = combat.status;
        if (combat.status.note) notes.push(combat.status.note);
    } catch (error) {
        console.error('[GoalPlanner] Reading combat rates failed:', error);
        notes.push('Combat could not be ranked — see the console.');
    }

    return {
        rates,
        ironCow,
        trainingMargin,
        trainingDrinkCost,
        trainingUpfront,
        trainingProfit,
        trainingSales,
        notes,
        combatStatus,
    };
}

/** Said when no volume could be read for anything */
const VOLUME_UNCHECKED_NOTE =
    'Market volume is not being checked, so a rate here is what its output is *worth*, not what ' +
    'you could sell. Turn on pooled market history to bound methods by how fast they actually trade.';

/**
 * The market's bound on a pricing, applied to the rates that turn out to be read.
 *
 * {@link measureGoldRates} prices what a method *produces*. This is the last step between production and coins:
 * somebody has to buy it. A rate whose output trades once a week cannot be earned at anything like its quoted pace,
 * and ranking it first is how the planner recommended a method that cannot be run. Training sells its output through
 * the same book, so its margin gets the same bound: without it a thin-market craft trained for XP counted every unit
 * sold at the quoted price.
 *
 * ## Why most rates never need asking about
 *
 * The bound only ever lowers a rate. A plan reads the ranking from the top down to some rate and no further, so a
 * rate that quotes less than that one *before* its bound cannot reach what the plan reads after it. The plans are
 * therefore made on the figures as they stand, the rates they read are bounded, and the plans are made again until
 * everything they read is bounded: the same answer as bounding the whole list first.
 *
 * With no volume to be had for anything (history off, the pool refusing), "nothing is checked" is itself the answer,
 * and it is only known once everything was asked: then the whole list is.
 *
 * @param {Object} measured - From {@link measureGoldRates}
 * @returns {Object} The bounds; the planning context reads its rates from here
 */
function createVolumeBounds(measured) {
    // An Iron Cow never sells on the market, so how fast an output trades there bounds nothing
    const entries = measured.rates.map((rate) => ({
        raw: rate,
        bounded: null,
        marked: null,
        settled: measured.ironCow,
    }));
    const quoted = (rate) => Number(rate?.goldPerHour) || 0;
    // The market reads top down, so the best-paying unbounded rate is always the next to ask about
    const unsettled = () => entries.filter((entry) => !entry.settled).sort((a, b) => quoted(b.raw) - quoted(a.raw));
    const trainingSaleCap = new Map();
    const quotedMargins = new Map(measured.trainingMargin);
    /** Actions whose training margin is still what the output is worth */
    const unsettledSales = new Map();
    const unsettleSales = () => {
        if (measured.ironCow) return;
        for (const sale of measured.trainingSales) unsettledSales.set(sale.actionHrid, sale);
    };
    unsettleSales();
    /** Which pool the bounds so far were made from */
    let source = volumeBasis();

    let checked = measured.ironCow;
    /** Every rate was asked about and nothing was known: a volume the training turns up later does not unsay it */
    let ranOut = false;
    let batchSize = VOLUME_BATCH;
    let ranked = null;
    let floor = Number.POSITIVE_INFINITY;
    const trainingRead = new Set();

    /** One known volume for the pool in use, from this pricing or an earlier one, is a market being checked */
    function noteWhetherChecked() {
        if (checked || ranOut || !anyVolumeMeasured()) return;
        checked = true;
        ranked = null;
    }

    /** Bound some rates, and forget the ranking they were in */
    async function bound(batch, onProgress) {
        let results = [];
        try {
            results = await boundRates(
                batch.map((entry) => entry.raw),
                { onProgress }
            );
        } catch (error) {
            // Left at what the output is worth, and not asked about again on this pricing
            console.error('[GoalPlanner] Bounding rates by market volume failed:', error);
        }
        batch.forEach((entry, index) => Object.assign(entry, results[index], { settled: true }));
        noteWhetherChecked();
        ranked = null;
    }

    return {
        trainingSaleCap,

        /** @returns {Array<Object>} Every rate, best first, bounded where it has been */
        rates() {
            if (!ranked) {
                ranked = entries
                    .map((entry) => (entry.bounded ? (checked ? entry.marked : entry.bounded) : entry.raw))
                    .sort((a, b) => quoted(b) - quoted(a));
            }
            return ranked;
        },

        /**
         * Undo every bound when the history source, or whether it is on, is not what they were made under: some
         * rates held to one pool's volumes beside others held to another's, or to none, is not a ranking.
         * @returns {Array<string>|null} Actions whose training margin is back to its quote; null when nothing moved
         */
        followSource() {
            const now = volumeBasis();
            if (now === source || measured.ironCow) return null;
            source = now;
            for (const entry of entries) Object.assign(entry, { bounded: null, marked: null, settled: false });
            unsettleSales();
            for (const [actionHrid, margin] of quotedMargins) measured.trainingMargin.set(actionHrid, margin);
            trainingSaleCap.clear();
            checked = false;
            ranOut = false;
            batchSize = VOLUME_BATCH;
            ranked = null;
            return measured.trainingSales.map((sale) => sale.actionHrid);
        },

        /** Start listening for what a round of planning reads */
        beginRound() {
            floor = Number.POSITIVE_INFINITY;
            trainingRead.clear();
        },
        noteRatesRead(lowest) {
            floor = Math.min(floor, lowest);
        },
        noteTrainingRead(actionHrids) {
            for (const actionHrid of actionHrids) trainingRead.add(actionHrid);
        },

        /**
         * Bound the next of what the round read.
         * @param {Function} onProgress - Told how far this batch's lookups have got
         * @returns {Promise<{done: boolean, trained?: Array<string>}>} `done` when all of it already was; `trained`
         *   names the actions whose training margin was just bounded
         */
        async next(onProgress) {
            noteWhetherChecked();
            const waiting = unsettled();
            // What is measured already costs nothing, needed or not
            const free = waiting.filter((entry) => !needsVolumeLookup(entry.raw));
            if (free.length) {
                await bound(free, onProgress);
                return { done: false };
            }
            const read = waiting.filter((entry) => quoted(entry.raw) >= floor);
            // Until one volume is known, whether anything is checked at all is still an open question
            const batch = read.length ? read : checked ? [] : waiting;
            if (batch.length) {
                await bound(batch.slice(0, batchSize), onProgress);
                // A market that answers nothing is going to be asked about everything: no use in small steps
                if (!checked) batchSize = Math.min(batchSize * 2, VOLUME_BATCH_MAX);
                return { done: false };
            }
            ranOut = !checked;
            const sales = checked
                ? [...trainingRead].map((actionHrid) => unsettledSales.get(actionHrid)).filter(Boolean)
                : [...unsettledSales.values()];
            if (!sales.length) return { done: true };
            for (const sale of sales) unsettledSales.delete(sale.actionHrid);
            await boundTrainingMargins(sales, measured.trainingMargin, trainingSaleCap, onProgress);
            return { done: false, trained: sales.map((sale) => sale.actionHrid) };
        },

        /** @returns {Array<string>} What the panel should say about the ranking */
        notes: () => (checked ? measured.notes : [...measured.notes, VOLUME_UNCHECKED_NOTE]),

        /**
         * When the pricing is worth redoing. Volumes the history pool would not give (it was cooling down after
         * refusing requests) leave rates counted at full price; that is said as the moment the pool answers again, so
         * the panel can ask again instead of leaving the warning for a manual Refresh.
         * @returns {number|null} Epoch ms, or null when nothing waits on the pool
         */
        retryAt() {
            const unmeasured =
                !checked ||
                entries.some((entry) => (entry.marked?.limits || []).some((limit) => limit.kind === 'unmeasured')) ||
                [...trainingSaleCap.values()].some((cap) => cap.unmeasured);
            const cooling = unmeasured ? volumeCooldownMs() : 0;
            return cooling > 0 ? Date.now() + cooling : null;
        },
    };
}

/**
 * What a training rate says about the market's bound on its sales.
 * @param {{proceedsPerHour: number, capPerHour: number, unmeasured?: string}} [cap] - From {@link boundTrainingMargins}
 * @returns {Object} Fields for the rate; none when the book does not limit it
 */
function saleCapFields(cap) {
    return {
        // Set only when the book limits the sales: goldPerHour already has the cap applied (at the
        // starting pace), these let a climb that speeds up keep the cap at its hourly figure
        ...(cap?.proceedsPerHour > 0
            ? { saleProceedsPerHour: cap.proceedsPerHour, saleCapPerHour: cap.capPerHour }
            : {}),
        // Set when the book's volume for what it sells was not measured: its sales are at full price
        ...(cap?.unmeasured ? { saleUnmeasured: cap.unmeasured } : {}),
    };
}

/**
 * What each action gives per hour, for one skill.
 *
 * Gold is carried alongside experience because a grind is rarely free: a plan
 * that trains Cheesesmithing to 90 and does not say what it costs is only half
 * an answer.
 *
 * @param {string} skillHrid - The skill
 * @param {Map<string, number>} goldByAction - Gold per hour, by action
 * @returns {Array<Object>} Rates, best first
 */
function measureXpRates(
    skillHrid,
    goldByAction,
    drinkCostByAction = new Map(),
    upfrontByAction = new Map(),
    saleCapByAction = new Map(),
    profitByAction = new Map()
) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return [];

    const bonusesOf = startBonusesByType(gameData.itemDetailMap || {});

    const rates = [];
    for (const [hrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (action.experienceGain?.skillHrid !== skillHrid) continue;
        if (!(action.experienceGain.value > 0)) continue;
        const measuredType = GATHERING_TYPES.includes(action.type) || PRODUCTION_TYPES.includes(action.type);

        try {
            // The coins are an hour's that also crafts an upgrade item cheaper to make than to buy, so the XP, the
            // time and the completions are read off that same hour
            const experience = includeUpgradeCrafts(calculateExpPerHour(hrid), profitByAction.get(hrid));
            if (!experience?.expPerHour) continue;
            rates.push({
                actionHrid: hrid,
                label: action.name || humanise(hrid),
                requiredLevel: action.levelRequirement?.level || 1,
                // Kept apart so the planner applies the same start rule as the gold ranking
                ...bonusesOf(action),
                xpPerHour: experience.expPerHour,
                xpPerAction: experience.modifiedXP,
                actionTime: experience.actionTime,
                totalEfficiency: experience.totalEfficiency,
                // Completions per hour at the level the margin was measured, efficiency repeats included
                actionsPerHour: experience.actionsPerHour,
                ...(experience.upgradeCrafts ? { countsUpgradeCrafts: true } : {}),
                // Gathering and production are costed above; a missing or unreadable margin
                // there is unknown, not free. Other types have no calculator to ask.
                goldPerHour: measuredType ? (goldByAction.get(hrid) ?? null) : 0,
                // The per-hour drink bill inside goldPerHour, which the planner charges by duration
                drinkCostPerHour: measuredType ? (drinkCostByAction.get(hrid) ?? 0) : 0,
                // One completion's inputs: the working capital needed to start, as the ranking carries it
                upfrontCost: measuredType ? (upfrontByAction.get(hrid) ?? 0) : 0,
                ...(measuredType ? saleCapFields(saleCapByAction.get(hrid)) : {}),
                goldKnown: !measuredType || Number.isFinite(goldByAction.get(hrid)),
            });
        } catch (error) {
            console.error(`[GoalPlanner] Rating ${hrid} failed:`, error);
        }
    }

    rates.sort((a, b) => b.xpPerHour - a.xpPerHour);
    return rates;
}

/**
 * Every action of one skill, with its coin side, including the ones not yet unlocked — for the leveling
 * route optimizer, on request only.
 *
 * The quick estimate only ever trains with what the character can start today, so the margins it reads
 * ({@link measureGoldRates}) are measured for those actions alone, and a locked action reaches it with an
 * unknown margin. A route that switches at an unlock needs that margin. This measures it with the same
 * calculators and the same rules — margin unknown when an input has no price, drinks apart (charged by
 * the clock), one completion's materials as the upfront bill, proceeds held to what the book absorbs — and
 * hands the result to {@link measureXpRates}, so a route rate and a quick-estimate rate cannot disagree
 * about an action both of them can see. The level every rate was measured at rides along, because a route
 * stage that starts higher swaps that level's efficiency for its own.
 *
 * Enhancing has one action whose rate depends on the item, every candidate open from level 1: its rates
 * are the quick estimate's own.
 *
 * @param {string} skillHrid - The skill
 * @param {Function} [onProgress] - Told how far the volume lookups have got
 * @returns {Promise<Array<Object>>} Rates for every action of the skill, best first
 */
async function measureRouteRates(skillHrid, onProgress) {
    if (skillHrid === ENHANCING_SKILL) {
        const measuredAtLevel = skillState(skillHrid).level;
        return measureEnhancingRates().map((rate) => ({ ...rate, measuredAtLevel }));
    }
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return [];
    // As for the quick estimate: an Iron Cow sells nothing on the market, so no book bounds its proceeds
    const ironCow = isIronCowCharacter();

    const margin = new Map();
    const drinkCost = new Map();
    const upfront = new Map();
    const saleCap = new Map();
    const profits = new Map();
    const sales = [];
    const breathe = pricingBreather();
    for (const [hrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (action.experienceGain?.skillHrid !== skillHrid) continue;
        const pause = breathe();
        if (pause) await pause;
        try {
            if (GATHERING_TYPES.includes(action.type)) {
                const profit = await calculateGatheringProfit(hrid, { keepSellTax: true });
                margin.set(hrid, trainingMarginOf(profit));
                drinkCost.set(hrid, trainingDrinkCostOf(profit));
                upfront.set(hrid, 0);
                noteTrainingSales(sales, hrid, profit, gatheringSaleLines(profit));
            } else if (PRODUCTION_TYPES.includes(action.type)) {
                const profit = await calculateProductionProfit(hrid, { keepSellTax: true });
                margin.set(hrid, trainingMarginOf(profit));
                drinkCost.set(hrid, trainingDrinkCostOf(profit));
                upfront.set(hrid, productionUpfrontCost(profit));
                profits.set(hrid, profit);
                noteTrainingSales(sales, hrid, profit, productionSaleLines(profit));
            }
        } catch (error) {
            console.error(`[GoalPlanner] Costing ${hrid} for a route failed:`, error);
        }
    }
    if (!ironCow) await boundTrainingMargins(sales, margin, saleCap, onProgress);
    // Read after the awaits, beside the experience rates: the efficiency inside them is this level's
    const measuredAtLevel = skillState(skillHrid).level;
    return measureXpRates(skillHrid, margin, drinkCost, upfront, saleCap, profits).map((rate) => {
        const type = gameData.actionDetailMap[rate.actionHrid]?.type;
        const costed = GATHERING_TYPES.includes(type) || PRODUCTION_TYPES.includes(type);
        // A type with no calculator (alchemy) reaches measureXpRates as a free 0. The quick estimate keeps
        // that; a route would rank it the cheapest and call it budget-safe, so here it is unknown, not free
        return costed
            ? { ...rate, measuredAtLevel }
            : { ...rate, goldPerHour: null, goldKnown: false, measuredAtLevel };
    });
}

/**
 * Experience per hour from enhancing, and the item that gives it.
 *
 * The one rate the codebase cannot hand over: the XPH panel works it out inside
 * a private helper, and enhancing has a single action whose experience depends
 * entirely on what is being enhanced. So the pieces are re-assembled here —
 * the Markov run, the per-level success and failure experience, the material
 * bill — from the exported functions that own each of them.
 *
 * Ranked over the enhanceable items already in the bag, because those are the
 * ones that can be started today, and quoted for short `+0 → +5` runs, which is
 * how enhancing is trained.
 *
 * @returns {Array<Object>} Rates, best first
 */
function measureEnhancingRates() {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) return [];

    // The character's own bench, always: this rates how fast THEIR skill climbs. The item-rule
    // surface ('planner') is for costing a piece, where the market can matter; it used to be
    // asked here with '/items/coin' as a stand-in, leaving the bench choice riding on whether
    // coin's game data happens to carry `isTradable`.
    const params = enhancementParamsFor('planner:training');
    const held = (dataManager.getInventory() || [])
        .filter((item) => item.itemLocationHrid === INVENTORY_LOCATION && item.count > 0 && !item.enhancementLevel)
        .map((item) => ({ hrid: item.itemHrid, details: gameData.itemDetailMap[item.itemHrid] }))
        .filter((entry) => entry.details?.enhancementCosts?.length)
        .sort((a, b) => (b.details.itemLevel || 0) - (a.details.itemLevel || 0))
        .slice(0, ENHANCING_XP_CANDIDATES);

    // The teas the bench drinks while it works: every one the benefits above credit (the flags), and the
    // equipped enhancing drinks (wisdom tea has no flag). Drunk by the clock, at the bench's concentration
    const teaHrids = new Set();
    const teaFlags = {
        enhancing: '/items/enhancing_tea',
        superEnhancing: '/items/super_enhancing_tea',
        ultraEnhancing: '/items/ultra_enhancing_tea',
        blessed: '/items/blessed_tea',
    };
    for (const [flag, teaHrid] of Object.entries(teaFlags)) {
        if (params.teas?.[flag]) teaHrids.add(teaHrid);
    }
    // Through the same action context the XP side resolves (a saved enhancing loadout's drinks, stocked
    // ones only), so a tea that lifts the predicted XP is the tea that is charged and reserved
    for (const drink of resolveActionContext('/action_types/enhancing').drinks || []) {
        if (drink?.itemHrid) teaHrids.add(drink.itemHrid);
    }
    const teasPerHour = calculateDrinksPerHour((Number(params.drinkConcentration) || 0) / 100);
    const teaBill = [...teaHrids].map((itemHrid) => {
        const priced = priceMaterial(itemHrid);
        const price = !priced.partial && priced.price > 0 ? priced.price : null;
        return { itemHrid, perHour: teasPerHour, unitPrice: price };
    });
    // Unpriced is unknown, not free: only the priced teas are in the coin figure
    const teaPerHour = teaBill.reduce((sum, tea) => sum + (tea.unitPrice ?? 0) * tea.perHour, 0);

    const rates = [];
    for (const { hrid, details } of held) {
        try {
            const run = calculateEnhancement({
                enhancingLevel: params.enhancingLevel,
                houseLevel: params.houseLevel,
                toolBonus: params.toolBonus || 0,
                speedBonus: params.speedBonus || 0,
                itemLevel: details.itemLevel || 0,
                targetLevel: ENHANCING_XP_TARGET_LEVEL,
                startLevel: 0,
                protectFrom: 0,
                blessedTea: params.teas?.blessed,
                guzzlingBonus: params.guzzlingBonus,
                blessedTeaBonus: params.blessedTeaBonus,
            });
            if (!run?.visitCounts || !(run.totalTime > 0)) continue;

            const benchWisdom = (params.experienceBonus || 0) / 100;
            let totalXP = 0;
            for (let level = 0; level < ENHANCING_XP_TARGET_LEVEL; level += 1) {
                const visits = run.visitCounts[level];
                if (!visits) continue;
                const successRate = (run.successRates[level]?.actualRate ?? 0) / 100;
                totalXP +=
                    visits *
                    (successRate * calculateSuccessXP(level, hrid, benchWisdom) +
                        (1 - successRate) * calculateFailureXP(level, hrid, benchWisdom));
            }
            // Epiphany (talisman): a chance of double XP on an action
            totalXP *= 1 + (params.epiphany || 0);
            if (!(totalXP > 0)) continue;

            let materialPerAttempt = 0;
            let materialUnpriced = false;
            for (const cost of details.enhancementCosts || []) {
                const priced = priceMaterial(cost.itemHrid);
                // A craft cost that skipped an unpriced input is a partial bill: unpriced, not cheap
                const price = priced.partial ? 0 : priced.price || 0;
                if (!(price > 0) && cost.count > 0) materialUnpriced = true;
                materialPerAttempt += (price || 0) * cost.count;
            }
            // An unpriced material would make this run look cheaper than it is: leave the
            // candidate out rather than quote a partial bill as a full one
            if (materialUnpriced) continue;

            const xpPerHour = (totalXP / run.totalTime) * 3600;
            rates.push({
                actionHrid: '/actions/enhancing/enhance',
                label: `${details.name || humanise(hrid)} +0 → +${ENHANCING_XP_TARGET_LEVEL}`,
                requiredLevel: 1,
                xpPerHour,
                xpPerAction: totalXP / run.attempts,
                actionTime: run.perActionTime,
                totalEfficiency: 0,
                // Enhancing has no efficiency repeats, so the level-by-level
                // climb the skilling calculator models does not apply
                flatRate: true,
                // The economic cost of an hour: materials plus every tea drunk, whether held or bought. The
                // planner turns it into coins out of pocket by netting the held tea off (teaBill)
                goldPerHour: -(materialPerAttempt * 3600) / run.perActionTime - teaPerHour,
                drinkCostPerHour: teaPerHour,
                teaBill,
            });
        } catch (error) {
            console.error(`[GoalPlanner] Rating enhancing on ${hrid} failed:`, error);
        }
    }

    rates.sort((a, b) => b.xpPerHour - a.xpPerHour);
    return rates;
}

/**
 * How long a crafting plan's crafts take at the character's own speed and efficiency: every step the plan's cost
 * says to craft, materials and upgrade item alike, each at least one whole action (a repeat cannot shorten a single
 * craft).
 * @param {Object} plan - A node of `computeBestCraftingPlan`
 * @returns {number} Seconds, 0 for a plan that buys the item
 */
function craftSecondsOf(plan) {
    let seconds = (plan.children || []).reduce((sum, child) => sum + craftSecondsOf(child), 0);
    const action =
        plan.strategy === 'craft' ? dataManager.getInitClientData()?.actionDetailMap?.[plan.actionHrid] : null;
    if (!action || !(plan.actionsNeeded > 0)) return seconds;
    const stats = calculateActionStats(action, {
        skills: dataManager.getSkills(),
        equipment: resolveActionContext(action.type).equipment,
        itemDetailMap: dataManager.getInitClientData().itemDetailMap,
        includeCommunityBuff: true,
    });
    const rounds = Math.max(1, plan.actionsNeeded / calculateEfficiencyMultiplier(stats?.totalEfficiency || 0));
    if (stats?.actionTime > 0) seconds += stats.actionTime * rounds;
    return seconds;
}

/**
 * Buy it or make it, whichever the book says is cheaper right now (priced on the player's Buy side).
 * @param {string} itemHrid - The item
 * @returns {Object|null} `{strategy, totalCost, buyPrice, craftCost, actionHrid, timeHours, requires}`
 */
function acquisitionFor(itemHrid) {
    const noMarket = cannotBuy();
    // The player's own Buy side (their profit pricing mode), as the planner's other materials use: a non-raw
    // mode makes the plan price each leg through the profit context, patient ticks included
    const mode = config.getSettingValue('profitCalc_pricingMode') || 'hybrid';
    // With nothing to buy, every recipe is crafted and a leaf has a source instead of a price
    const plan = noMarket
        ? computeBestCraftingPlan(itemHrid, 1, mode, new Set(), new Map(), 0, undefined, true)
        : computeBestCraftingPlan(itemHrid, 1, mode);
    if (!plan || (!noMarket && !Number.isFinite(plan.totalCost))) return null;
    const source = noMarket && plan.strategy !== 'craft' ? leafSource(itemHrid) : null;

    const eligibility = craftPlanEligibility(plan);
    // Every chosen intermediate is a prerequisite too, not just the final recipe.
    const bySkill = new Map();
    for (const requirement of eligibility.requirements) {
        const { skillHrid, level, teaSkillLevelBonus, actionLevelBonus } = requirement;
        if (level <= 1 && Math.trunc(actionLevelBonus) <= 0) continue;
        const needed = level + Math.trunc(actionLevelBonus) - teaSkillLevelBonus;
        const previous = bySkill.get(skillHrid);
        if (
            !previous ||
            needed > previous.level + Math.trunc(previous.actionLevelBonus) - previous.teaSkillLevelBonus
        ) {
            bySkill.set(skillHrid, { skillHrid, level, teaSkillLevelBonus, actionLevelBonus });
        }
    }
    const requires = [...bySkill.values()];

    return {
        eligibility,
        strategy: plan.strategy,
        // A shop still sells to an Iron Cow; the plan's other prices are the market's
        totalCost: noMarket ? (plan.strategy === 'craft' ? 0 : getShopCoinCost(itemHrid)) : plan.totalCost,
        ...(source ? { getVerb: source.verb, where: source.where, sourceActionHrid: source.actionHrid } : {}),
        unitCost: plan.unitCost,
        buyPrice: plan.buyPrice ?? null,
        craftCost: plan.craftCost ?? null,
        actionHrid: plan.actionHrid || null,
        actionsNeeded: plan.actionsNeeded || 0,
        timeHours: craftSecondsOf(plan) / 3600,
        requires,
        children: plan.children || [],
    };
}

/**
 * What it costs to take an item to a level.
 *
 * The path optimiser answers the from-scratch case, including which level to
 * start protecting from and whether mirroring beats grinding. A character who
 * already holds a partly enhanced copy is a different chain — one that can fall
 * back below where it started — so that case is run through the Markov
 * calculator directly at the protection level the optimiser chose, priced off
 * the same per-attempt bill.
 *
 * @param {Object} request - `{itemHrid, targetLevel, startLevel}`
 * @returns {Object|null} The run, or null when the item cannot be enhanced
 */
function enhancementRun({ itemHrid, targetLevel, startLevel = 0 }) {
    const params = enhancementParamsFor('planner', itemHrid);
    const path = calculateEnhancementPath(itemHrid, targetLevel, params);
    const strategy = path?.optimalStrategy;
    if (!strategy) return null;

    const source = describeEnhancementSource(params);
    const common = {
        protectFrom: strategy.protectFrom,
        usedMirror: Boolean(strategy.usedMirror),
        baseCost: strategy.baseCost,
        primaryBaseCost: strategy.usedMirror ? strategy.primaryBaseCost : null,
        paramsSource: source.kind,
        paramsNote: source.detail,
        xpPerHour: path.xpPerHour,
    };

    if (startLevel > 0 && strategy.usedMirror)
        return heldMirrorRun({ itemHrid, targetLevel, startLevel, params, common });

    if (!(startLevel > 0)) {
        return {
            ...common,
            attempts: strategy.expectedAttempts,
            totalTimeSeconds: strategy.totalTime,
            materialCost: strategy.materialCost,
            protectionCost: strategy.protectionCost,
            protectionCount: strategy.protectionCount,
            totalCost: strategy.totalCost,
            materialBill: strategy.materialBill || [],
            fromLevel: 0,
        };
    }

    const itemLevel = dataManager.getItemDetails(itemHrid)?.itemLevel || 0;
    const run = calculateEnhancement({
        enhancingLevel: params.enhancingLevel,
        houseLevel: params.houseLevel,
        toolBonus: params.toolBonus || 0,
        speedBonus: params.speedBonus || 0,
        itemLevel,
        targetLevel,
        startLevel,
        protectFrom: strategy.protectFrom,
        blessedTea: params.teas?.blessed,
        guzzlingBonus: params.guzzlingBonus,
        blessedTeaBonus: params.blessedTeaBonus,
        // The protection a partial run spends is a real item, never a Philosopher's Mirror: Conservation applies
        conservation: params.conservation,
    });

    // The per-attempt bill the optimiser already priced, reused rather than
    // rebuilt so a partial run and a full one cannot disagree about materials
    const perAttempt = strategy.expectedAttempts > 0 ? strategy.materialCost / strategy.expectedAttempts : 0;
    // The optimiser's own protection price when it spent any; otherwise the cheapest protection on the
    // book. One nobody prices, or a craft bill missing an input, is an unknown cost: the run keeps its
    // protection line flagged rather than pricing the protections at zero
    let protectionUnit = 0;
    let protectionUnknown = false;
    let protectionItemHrid = null;
    if (strategy.protectionCount > 0) {
        protectionUnit = strategy.protectionCost / strategy.protectionCount;
    } else if (run.protectionCount > 0) {
        const cheapest = getCheapestProtectionPrice(itemHrid);
        protectionItemHrid = cheapest?.itemHrid || null;
        if (cheapest?.price > 0) protectionUnit = cheapest.price;
        protectionUnknown = !(cheapest?.price > 0) || Boolean(cheapest.partial);
    }

    const materialCost = perAttempt * run.attempts;
    const protectionCost = protectionUnit * run.protectionCount;
    const bill = rescaleMaterialBill(strategy.materialBill, {
        attempts: run.attempts,
        fromAttempts: strategy.expectedAttempts,
        protectionCount: run.protectionCount,
        fromProtectionCount: strategy.protectionCount,
    });
    // The optimiser spent no protection, so its bill has no line for one: add the priced-or-flagged line
    if (strategy.protectionCount <= 0 && run.protectionCount > 0) {
        bill.push({
            itemHrid: protectionItemHrid,
            name: protectionItemHrid ? protectionItemHrid.split('/').pop() : 'protection',
            count: run.protectionCount,
            unitPrice: protectionUnit,
            totalCost: protectionCost,
            kind: 'protection',
            ...(protectionUnknown ? { partial: true } : {}),
        });
    }

    return {
        ...common,
        attempts: run.attempts,
        totalTimeSeconds: run.totalTime,
        materialCost,
        protectionCost,
        protectionCount: run.protectionCount,
        // baseCost is subtracted by the engine, which buys the base separately;
        // a run that starts from a copy already held pays for no base at all
        baseCost: 0,
        totalCost: materialCost + protectionCost,
        materialBill: bill,
        fromLevel: startLevel,
    };
}

/**
 * A run from a partly enhanced copy when the from-scratch plan uses Philosopher's Mirrors.
 *
 * The held copy is the primary item of the mirror chain, so only what is left to do is paid for: the ordinary
 * climb from the level it stands on to the level the mirrors take over, then one mirror and one built copy
 * (two levels below) per mirrored level. Every switch level is priced, the plain climb to the target among
 * them, and the cheapest is kept.
 *
 * The total and the bill still hold the held copy at its +0 price, stated as `primaryBaseCost`, the way a
 * from-scratch mirror run does: the engine takes that copy out of both.
 *
 * @param {Object} request - `{itemHrid, targetLevel, startLevel, params, common}`
 * @returns {Object|null} The run, or null when a level on the way cannot be costed
 */
function heldMirrorRun({ itemHrid, targetLevel, startLevel, params, common }) {
    const pathTo = (hrid, level) => calculateEnhancementPath(hrid, level, params)?.optimalStrategy || null;

    // A +1 is never mirrored or protected: its bill is the per-attempt recipe, its time the time of one action
    const single = pathTo(itemHrid, 1);
    if (!(single?.expectedAttempts > 0)) return null;
    const secondsPerAction = single.totalTime / single.expectedAttempts;
    const recipe = (single.materialBill || []).filter((line) => line.kind === 'material');

    const unrefined = itemHrid.replace(/_refined$/, '');
    const copyHrid = dataManager.getItemDetails(unrefined) ? unrefined : itemHrid;
    const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
    const protection = getCheapestProtectionPrice(itemHrid);
    const mirror = priceMirror();
    const blessedChance = blessedMirrorChance(params);

    const planSwitchingAt = (switchLevel) => {
        const plan = {
            attempts: 0,
            totalTimeSeconds: 0,
            protectFrom: common.protectFrom,
            protectionCount: 0,
            lines: [],
        };
        const climbTo = switchLevel - 1;
        if (climbTo > startLevel) {
            const protectFrom = pathTo(itemHrid, climbTo)?.protectFrom ?? 0;
            const climb = calculateEnhancement({
                enhancingLevel: params.enhancingLevel,
                houseLevel: params.houseLevel,
                toolBonus: params.toolBonus || 0,
                speedBonus: params.speedBonus || 0,
                itemLevel: dataManager.getItemDetails(itemHrid)?.itemLevel || 0,
                targetLevel: climbTo,
                startLevel,
                protectFrom,
                blessedTea: params.teas?.blessed,
                guzzlingBonus: params.guzzlingBonus,
                blessedTeaBonus: params.blessedTeaBonus,
                conservation: params.conservation,
            });
            plan.attempts = climb.attempts;
            plan.totalTimeSeconds = climb.totalTime;
            plan.protectFrom = protectFrom;
            plan.protectionCount = climb.protectionCount;
            for (const line of recipe) {
                plan.lines.push({ ...line, count: line.count * (climb.attempts / single.expectedAttempts) });
            }
            if (climb.protectionCount > 0) {
                const priced = protection?.price > 0;
                plan.lines.push({
                    itemHrid: protection?.itemHrid || null,
                    name: protection?.itemHrid ? nameOf(protection.itemHrid) : 'protection',
                    count: climb.protectionCount,
                    unitPrice: priced ? protection.price : 0,
                    kind: 'protection',
                    ...(!priced || protection.partial ? { partial: true } : {}),
                });
            }
        }

        // A step into a level runs only when the chain stands on the level below (Blessed Tea can skip one)
        const mirrored = Array.from({ length: targetLevel + 1 }, (_, level) => level >= switchLevel);
        const landing = mirrorLandingOdds(mirrored, blessedChance);
        for (let level = switchLevel; level <= targetLevel; level++) {
            const steps = landing[level - 1];
            const copy = pathTo(copyHrid, level - 2);
            if (!copy) return null;
            plan.attempts += steps * (copy.expectedAttempts + 1);
            plan.totalTimeSeconds += steps * (copy.totalTime + secondsPerAction);
            plan.lines.push({
                itemHrid: MIRROR_HRID,
                name: nameOf(MIRROR_HRID),
                count: steps,
                unitPrice: mirror?.price || 0,
                kind: 'mirror',
                ...(mirror?.partial ? { partial: true } : {}),
            });
            for (const line of copy.materialBill || []) plan.lines.push({ ...line, count: line.count * steps });
            // A mirrored copy's own bill lists its +0 copies; an ordinary climb states the one it starts from here
            if (!copy.usedMirror) {
                plan.lines.push({
                    itemHrid: copyHrid,
                    name: nameOf(copyHrid),
                    count: steps,
                    unitPrice: copy.baseCost || 0,
                    kind: 'base',
                });
            }
        }
        plan.cost = plan.lines.reduce((sum, line) => sum + line.count * (line.unitPrice || 0), 0);
        return plan;
    };

    let best = null;
    for (let switchLevel = Math.max(3, startLevel + 1); switchLevel <= targetLevel + 1; switchLevel++) {
        const plan = planSwitchingAt(switchLevel);
        if (plan && (!best || plan.cost < best.cost)) best = { ...plan, usedMirror: switchLevel <= targetLevel };
    }
    if (!best) return null;

    const heldUnit = single.baseCost || 0;
    const held = { itemHrid, name: nameOf(itemHrid), count: 1, unitPrice: heldUnit, kind: 'base' };
    const merged = new Map();
    for (const line of [...best.lines, held]) {
        const key = `${line.kind}|${line.itemHrid}`;
        const into = merged.get(key) || { ...line, count: 0, totalCost: 0 };
        into.count += line.count;
        into.totalCost += line.count * (line.unitPrice || 0);
        if (line.partial) into.partial = true;
        merged.set(key, into);
    }

    return {
        ...common,
        protectFrom: best.protectFrom,
        usedMirror: best.usedMirror,
        attempts: best.attempts,
        totalTimeSeconds: best.totalTimeSeconds,
        materialCost: 0,
        protectionCost: 0,
        protectionCount: best.protectionCount,
        baseCost: heldUnit,
        primaryBaseCost: heldUnit,
        totalCost: best.cost + heldUnit,
        materialBill: [...merged.values()],
        fromLevel: startLevel,
    };
}

/**
 * The optimiser's bill, restated for a run that starts part of the way up.
 *
 * Same reasoning as the cost above it: the shorter chain is a different Markov
 * run but the same per-attempt recipe, so the bill is scaled by the ratio of
 * attempts rather than rebuilt — a partial run and a full one cannot then
 * disagree about what an attempt consumes.
 *
 * Base and mirror lines are dropped. A character already holding a partly
 * enhanced copy is not buying it again, and a held copy whose best route uses
 * mirrors is costed by {@link heldMirrorRun} instead.
 *
 * @param {Array<Object>} bill - `materialBill` from the optimiser's strategy
 * @param {Object} ratios - `{attempts, fromAttempts, protectionCount, fromProtectionCount}`
 * @returns {Array<Object>} The rescaled bill
 */
function rescaleMaterialBill(bill, { attempts, fromAttempts, protectionCount, fromProtectionCount }) {
    if (!Array.isArray(bill)) return [];

    const materialRatio = fromAttempts > 0 ? attempts / fromAttempts : 0;
    const protectionRatio = fromProtectionCount > 0 ? protectionCount / fromProtectionCount : 0;

    const rescaled = [];
    for (const line of bill) {
        if (line.kind === 'base' || line.kind === 'mirror') continue;
        const ratio = line.kind === 'protection' ? protectionRatio : materialRatio;
        const count = (line.count || 0) * ratio;
        if (!(count > 0)) continue;
        rescaled.push({ ...line, count, totalCost: (line.unitPrice || 0) * count });
    }
    return rescaled;
}

/**
 * Assemble everything the planner needs, once.
 *
 * @param {Object} [options] - Options
 * @param {boolean} [options.measureRates=true] - Rank every activity's income. Off for a
 *   redraw that only needs names and levels, since the ranking is the expensive part.
 * @param {() => Array<Object>} [options.goalsNow] - The goals it is for: what they ask for is priced here too, so
 *   that every figure of a pricing is made from the same prices, gear and settings
 * @param {() => boolean} [options.gone] - Whether the pricing is no longer wanted
 * @returns {Promise<Object>} A context for {@link planWithVolumes}, which bounds its rates by what the market
 *   absorbs as the plans read them
 */
export async function buildPlannerContext({ measureRates = true, goalsNow = () => [], gone } = {}) {
    if (!marketAPI.isLoaded?.()) {
        try {
            await marketAPI.fetch();
        } catch (error) {
            console.error('[GoalPlanner] Loading market data failed:', error);
        }
    }

    return onSteadyInputs(async () => {
        const context = await priceContext(measureRates);
        await priceGoals(goalsNow, context, gone);
        return context;
    }, gone);
}

/**
 * One pricing for {@link buildPlannerContext}.
 * @param {boolean} measureRates - Whether to rank every activity's income
 * @returns {Promise<Object>} The context
 */
async function priceContext(measureRates) {
    // Taken before anything is priced: when the prices never stop moving, the older time is the honest one
    const pricedAt = marketAPI.lastFetchTimestamp || null;

    const gameData = dataManager.getInitClientData();
    const measured = measureRates
        ? await measureGoldRates()
        : {
              rates: [],
              ironCow: false,
              trainingMargin: new Map(),
              trainingDrinkCost: new Map(),
              trainingUpfront: new Map(),
              trainingProfit: new Map(),
              trainingSales: [],
              notes: [],
              combatStatus: null,
          };
    const volumes = createVolumeBounds(measured);

    const acquisitions = new Map();
    const runs = new Map();
    const xpCache = new Map();
    const routeCache = new Map();
    /** Skill → the progress listeners of the route pricing still running for it */
    const routeSweeps = new Map();
    const houseCosts = new Map();

    return {
        now: Date.now(),
        // When the quotes were true (the snapshot's own time, whether fetched just now or
        // loaded from an older cache). Null when no market data loaded at all.
        pricedAt,
        gold: coinsHeld(),
        levelExperienceTable: gameData?.levelExperienceTable || null,
        // Kept with each plan and drawn again days later, so it states no age: the panel's header does, from `pricedAt`
        pricingNote: `${pricedAt ? '' : 'Priced with no market data loaded. '}Costs move with the book — re-price before committing.`,

        // What a rate provider wants said out loud: a combat snapshot that is
        // missing or stale is a fact about the ranking, not a silent omission
        // Whether the market's volume is checked at all is known, and said, once plans have asked for some
        rateNotes: measured.notes,

        // When the history pool, which had been refusing requests, may be asked again for the volumes this pricing
        // could not measure; null when nothing is waiting on it
        volumeRetryAt: null,

        // Which loadout the combat rates were judged against, and what else
        // could have been picked — the panel offers the choice when there is one
        combatStatus: measured.combatStatus,

        ...goalNames,
        // A stored hrid as the game lists it now (a belt saved under its old hrid)
        liveItemHrid: (itemHrid) => resolveBeltHrid(itemHrid, gameData?.itemDetailMap),

        skill: skillState,
        owned: availableCount,
        reservationsOn: reservationsEnabled,
        reservationNote: (short, itemHrid, goalId, sharers) =>
            shortfallNote(short, itemHrid, 0, { excludeOwner: goalOwners(goalId, sharers) }),
        ownedEnhancementLevel: bestOwnedLevel,
        wornCount,
        houseLevel: (roomHrid) => dataManager.getHouseRoomLevel(roomHrid),

        goldRates: volumes.rates,
        noteRatesRead: volumes.noteRatesRead,
        noteTrainingRead: volumes.noteTrainingRead,
        _volumes: volumes,

        xpRates: (skillHrid) => {
            if (xpCache.has(skillHrid)) return xpCache.get(skillHrid);
            const ranked =
                skillHrid === ENHANCING_SKILL
                    ? measureEnhancingRates()
                    : measureXpRates(
                          skillHrid,
                          measured.trainingMargin,
                          measured.trainingDrinkCost,
                          measured.trainingUpfront,
                          volumes.trainingSaleCap,
                          measured.trainingProfit
                      );
            xpCache.set(skillHrid, ranked);
            return ranked;
        },

        // The coin side of rates already handed out, after their margins met the market's volume. Only that side:
        // the rest was measured at one level in one kit, and measuring it again would mix two moments
        _repriceTraining: (actionHrids) => {
            const moved = new Set(actionHrids);
            for (const [skillHrid, ranked] of xpCache) {
                if (!ranked.some((rate) => moved.has(rate.actionHrid))) continue;
                xpCache.set(
                    skillHrid,
                    ranked.map((rate) => {
                        if (!moved.has(rate.actionHrid)) return rate;
                        // What the last bound said goes with it
                        const {
                            saleProceedsPerHour: _proceeds,
                            saleCapPerHour: _cap,
                            saleUnmeasured: _unmeasured,
                            ...unbounded
                        } = rate;
                        return {
                            ...unbounded,
                            goldPerHour: measured.trainingMargin.get(rate.actionHrid) ?? null,
                            ...saleCapFields(volumes.trainingSaleCap.get(rate.actionHrid)),
                        };
                    })
                );
            }
        },

        // Every action of the skill, locked ones included, for the leveling route optimizer. Asked only
        // when the player presses Optimize route; memoised with the rest of this pricing, so Refresh
        // (a new context) is what re-measures it, or a change of the pool that says how fast things sell
        routeRates: (skillHrid, { onProgress } = {}) => {
            const key = `${skillHrid}|${volumeBasis()}`;
            // Everyone waiting on this skill's one measurement hears about it, not only whoever
            // started it: a second press joins the sweep already running and must not sit on a
            // line that never moves. Each listener is its caller's own.
            let sweep = routeSweeps.get(key);
            if (!routeCache.has(key)) {
                sweep = { listeners: new Set(), last: undefined };
                routeSweeps.set(key, sweep);
                const tell = (progress) => {
                    sweep.last = progress;
                    for (const listener of [...sweep.listeners]) {
                        try {
                            listener(progress);
                        } catch (error) {
                            console.error('[GoalPlanner] A pricing progress callback failed:', error);
                        }
                    }
                };
                const pending = (async () => {
                    try {
                        const rates = await onSteadyInputs(() => measureRouteRates(skillHrid, tell));
                        // Measured again under another pool than the one it is filed under
                        if (`${skillHrid}|${volumeBasis()}` !== key) routeCache.delete(key);
                        return rates;
                    } catch (error) {
                        // A failed measurement is not remembered: the next press tries again
                        routeCache.delete(key);
                        throw error;
                    } finally {
                        routeSweeps.delete(key);
                    }
                })();
                routeCache.set(key, pending);
            }
            if (typeof onProgress === 'function' && sweep) {
                sweep.listeners.add(onProgress);
                if (sweep.last) onProgress(sweep.last);
            }
            return routeCache.get(key);
        },

        noMarket: () => cannotBuy(),

        acquire: (itemHrid) => {
            const key = `${cannotBuy()}|${itemHrid}`;
            if (!acquisitions.has(key)) acquisitions.set(key, acquisitionFor(itemHrid));
            return acquisitions.get(key);
        },

        enhance: (request) => {
            const key = `${request.itemHrid}|${request.startLevel || 0}|${request.targetLevel}`;
            if (!runs.has(key)) runs.set(key, enhancementRun(request));
            return runs.get(key);
        },

        // Filled in by withHouseCosts before planning, because the house
        // calculator is asynchronous and the planner's lookups are not
        houseCost: (roomHrid, fromLevel, toLevel) => houseCosts.get(`${roomHrid}|${fromLevel}|${toLevel}`) ?? null,

        _houseCosts: houseCosts,
    };
}

/**
 * {@link withHouseCosts} for a list that changes while it is planned: called before each round, it prices the houses
 * that are new since the last one. Each is tried once, so one that cannot be priced is not asked for every round.
 *
 * @param {Object} context - The planning context
 * @returns {(goalsNow: () => Array<Object>) => Promise<void>} Settles once no goal on the list is untried
 */
function houseCostsOnce(context) {
    const tried = new Set();
    return async (goalsNow) => {
        for (;;) {
            const added = goalsNow().filter((goal) => {
                if (goal?.type !== 'house') return false;
                const key = `${goal.roomHrid}|${context.houseLevel(goal.roomHrid)}|${goal.targetLevel}`;
                if (tried.has(key)) return false;
                tried.add(key);
                return true;
            });
            if (!added.length) return;
            await withHouseCosts(context, added);
        }
    };
}

/**
 * Work out what each goal asks the context for: its craft tree, its enhancement path, its house. That is some
 * milliseconds a goal and the context keeps each answer, so taking them one at a time leaves the planning that
 * follows with nothing long to do.
 *
 * @param {() => Array<Object>} goalsNow - The goals
 * @param {Object} context - The planning context
 * @param {() => boolean} [gone] - Whether the answers are no longer wanted
 * @param {Function} [costHouses] - From {@link houseCostsOnce}
 * @returns {Promise<void>}
 */
async function priceGoals(goalsNow, context, gone = () => false, costHouses = houseCostsOnce(context)) {
    const breathe = pricingBreather();
    await costHouses(goalsNow);
    if (gone()) return;
    for (const goal of [...goalsNow()]) {
        planGoals([goal], context);
        const pause = breathe();
        if (pause) await pause;
        if (gone()) return;
    }
}

/**
 * Plan every goal, with every rate the plans read held to what the market absorbs.
 *
 * See {@link createVolumeBounds} for why this asks the market about a fraction of the ranking and still says what
 * bounding all of it would. The bounds stay on the context, so planning again on the same prices asks only about what
 * a new goal reads for the first time. When the history source has changed since, every bound is made again under the
 * new one.
 *
 * @param {() => Array<Object>} goalsNow - The goals, read again each round: one can go while the market is asked
 * @param {Object} context - From {@link buildPlannerContext}; its `rateNotes` and `volumeRetryAt` are brought up to date
 * @param {Object} [options] - Options
 * @param {Function} [options.onProgress] - Told `{done, total}` as volumes are looked up, one count over all the
 *   rounds (so the total grows), and `null` when the lookups are over. Per call, never shared.
 * @param {() => boolean} [options.gone] - Whether the plans are no longer wanted (the character changed)
 * @returns {Promise<{plans: Array<Object>, asked: boolean}|null>} The plans, and whether the market was asked anything
 *   for them; null when they stopped being wanted
 */
export async function planWithVolumes(goalsNow, context, { onProgress, gone = () => false } = {}) {
    const volumes = context._volumes;
    let asked = false;
    const progress = continuousProgress((value) => {
        if (value) asked = true;
        if (typeof onProgress === 'function') onProgress(value);
    });
    try {
        const breathe = pricingBreather();
        const costHouses = houseCostsOnce(context);
        await priceGoals(goalsNow, context, gone, costHouses);
        if (gone()) return null;
        for (;;) {
            const unbounded = volumes.followSource();
            if (unbounded) {
                context._repriceTraining(unbounded);
                context.volumeRetryAt = null;
            }
            // A house goal can be added while the market is asked, and its plan needs its cost in hand
            await costHouses(goalsNow);
            if (gone()) return null;
            volumes.beginRound();
            const plans = planGoals(goalsNow(), context);
            const step = await volumes.next(progress.sweep);
            if (gone()) return null;
            if (step.done) {
                context.rateNotes = volumes.notes();
                // A cool-down that has run out leaves what it refused unmeasured until the next pricing, so the moment
                // it named stands
                context.volumeRetryAt = volumes.retryAt() ?? context.volumeRetryAt ?? null;
                return { plans, asked };
            }
            if (step.trained) context._repriceTraining(step.trained);
            const pause = breathe();
            if (pause) await pause;
            if (gone()) return null;
        }
    } finally {
        progress.finish();
    }
}

/**
 * Price the house upgrades a set of goals needs, and fold them into a context.
 *
 * Separate from {@link buildPlannerContext} because the house calculator is
 * asynchronous per level and the planner's lookups are not; pre-resolving only
 * the rooms actually asked for keeps that from becoming a scan of every room in
 * the house.
 *
 * @param {Object} context - A context from `buildPlannerContext`
 * @param {Array<Object>} goals - The goals about to be planned
 * @returns {Promise<Object>} The same context, house costs filled in
 */
export async function withHouseCosts(context, goals) {
    const wanted = (Array.isArray(goals) ? goals : []).filter((goal) => goal?.type === 'house');
    if (!wanted.length) return context;

    try {
        await houseCostCalculator.initialize();
    } catch (error) {
        console.error('[GoalPlanner] Preparing the house calculator failed:', error);
    }

    for (const goal of wanted) {
        const fromLevel = context.houseLevel(goal.roomHrid);
        const toLevel = Number(goal.targetLevel);
        if (!(toLevel > fromLevel)) continue;

        const key = `${goal.roomHrid}|${fromLevel}|${toLevel}`;
        if (context._houseCosts.get(key)) continue;
        try {
            const cost = await houseCostCalculator.calculateCumulativeCost(goal.roomHrid, fromLevel, toLevel);
            const materials = (cost?.materials || []).map((material) => ({
                ...material,
                name: houseCostCalculator.getItemName(material.itemHrid),
            }));
            context._houseCosts.set(key, { ...cost, materials });
        } catch (error) {
            console.error(`[GoalPlanner] Costing ${goal.roomHrid} failed:`, error);
            context._houseCosts.set(key, null);
        }
    }

    return context;
}

export default {
    buildPlannerContext,
    planWithVolumes,
    withHouseCosts,
    coinsHeld,
};
