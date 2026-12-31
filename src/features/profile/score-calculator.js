/**
 * Combat Score Calculator
 * Calculates player gear score based on:
 * - House Score: Cost of battle houses
 * - Ability Score: Cost to reach current ability levels
 * - Equipment Score: Cost to enhance equipped items
 * - Talisman Score: Cores and orbs to make talismans of the slotted grades
 */

import { explainAbilityCost } from '../../utils/ability-cost-calculator.js';
import { calculateBattleHousesCost } from '../../utils/house-cost-calculator.js';
import dataManager from '../../core/data-manager.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import { getItemPrice, getItemPriceInfo } from '../../utils/market-data.js';
import { createPacer, talismanWorth } from '../../utils/talisman-worth.js';
import { orbCoinPrices } from '../../utils/talisman-orb-weights.js';
import { estimatedInputPrice, orbRecipeCost } from '../../utils/talisman-orb-recipe-cost.js';
import { freshCores } from '../../utils/talisman-orb-costs.js';
import { REROLL_MODES } from '../../utils/talisman-reroll-solver.js';
import config from '../../core/config.js';
import { calculateEnhancementBatch } from '../../utils/enhancement-worker-manager.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { applyMirrorOptimization, blessedMirrorChance } from '../../utils/enhancement-calculator.js';
import {
    perAttemptMaterialCost,
    priceBase,
    priceMirror,
    priceProtection,
} from '../../utils/enhancement-input-pricing.js';

/**
 * The plain item a refined piece is mirrored with, or null for anything else.
 * @param {string} itemHrid - e.g. `/items/griffin_bulwark_refined`
 * @returns {string|null}
 */
function unrefinedBaseOf(itemHrid) {
    if (!String(itemHrid || '').endsWith('_refined')) return null;
    const base = String(itemHrid).replace(/_refined$/, '');
    return dataManager.getInitClientData()?.itemDetailMap?.[base] ? base : null;
}

/** How long one slice of the pricing pass may run before it yields to the browser */
const YIELD_SLICE_MS = 12;

// A profile score prices every piece at the ask, so another player's score never moves with the
// viewer's profit mode
const ASK = { mode: 'ask' };
import { getShopCoinCost } from '../../utils/game-lookups.js';
import { buildGoldPerCredit, priceGuildCreditCosts } from '../../utils/guild-credit-pricing.js';

/**
 * Token-based item data for untradeable back slot items (capes/cloaks/quivers)
 * These items are purchased with dungeon tokens and have no market data
 */
const CAPE_ITEM_TOKEN_DATA = {
    '/items/chimerical_quiver': {
        tokenCost: 35000,
        tokenShopItems: [
            { hrid: '/items/griffin_leather', cost: 600 },
            { hrid: '/items/manticore_sting', cost: 1000 },
            { hrid: '/items/jackalope_antler', cost: 1200 },
            { hrid: '/items/dodocamel_plume', cost: 3000 },
            { hrid: '/items/griffin_talon', cost: 3000 },
        ],
    },
    '/items/sinister_cape': {
        tokenCost: 27000,
        tokenShopItems: [
            { hrid: '/items/acrobats_ribbon', cost: 2000 },
            { hrid: '/items/magicians_cloth', cost: 2000 },
            { hrid: '/items/chaotic_chain', cost: 3000 },
            { hrid: '/items/cursed_ball', cost: 3000 },
        ],
    },
    '/items/enchanted_cloak': {
        tokenCost: 27000,
        tokenShopItems: [
            { hrid: '/items/royal_cloth', cost: 2000 },
            { hrid: '/items/knights_ingot', cost: 2000 },
            { hrid: '/items/bishops_scroll', cost: 2000 },
            { hrid: '/items/regal_jewel', cost: 3000 },
            { hrid: '/items/sundering_jewel', cost: 3000 },
        ],
    },
};

/**
 * Skill classification for equipment categorization
 */
const COMBAT_SKILLS = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic', 'prayer'];
const SKILLING_SKILLS = [
    'milking',
    'foraging',
    'woodcutting',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'brewing',
    'cooking',
    'alchemy',
    'enhancing',
];

/**
 * Categorize equipment item by skill requirements
 * @param {string} slot - Item slot HRID (e.g., "/item_locations/neck")
 * @param {Object} equipmentDetail - Equipment detail from item data
 * @returns {Object} {combat: boolean, skiller: boolean}
 */
function categorizeEquipmentItem(slot, equipmentDetail) {
    // Tools always go to skiller only (regardless of requirements)
    if (slot.endsWith('_tool')) {
        return { combat: false, skiller: true };
    }

    // A total level gate (pouches, belts) says nothing about what the piece is for
    const requirements = (equipmentDetail?.levelRequirements || []).filter(
        (req) => req.skillHrid !== '/skills/total_level'
    );

    // No requirements → both scores
    if (requirements.length === 0) {
        return { combat: true, skiller: true };
    }

    // Check for combat vs skilling requirements
    const hasCombat = requirements.some((req) => COMBAT_SKILLS.some((skill) => req.skillHrid.includes(skill)));
    const hasSkilling = requirements.some((req) => SKILLING_SKILLS.some((skill) => req.skillHrid.includes(skill)));

    return { combat: hasCombat, skiller: hasSkilling };
}

/**
 * Calculate combat score from profile data
 *
 * Every breakdown row carries `name` and `value` — a label and its score,
 * already rounded to one decimal — plus the raw `cost` in coins and whatever
 * identifies the thing: `itemHrid`/`slot`/`enhancementLevel` for equipment,
 * `hrid`/`itemHrid`/`level` for abilities, `level` for houses, `hrid`/`level`/
 * `tokens` for shrines. The rounded string is what a display prints; the raw
 * cost is what anything ordering or summing the rows should use.
 *
 * @param {Object} profileData - Profile data from game
 * @returns {Promise<Object>} {total, house, ability, equipment, guildShrine, guildShrineKnown, talismanKnown,
 *   talismanCombat, skillerTalisman, breakdown}
 */
export async function calculateCombatScore(profileData) {
    try {
        // 1. Calculate House Score
        const houseResult = calculateHouseScore(profileData);

        // 2. Calculate Ability Score
        const abilityResult = calculateAbilityScore(profileData);

        // 2b. Guild shrine levels, when the payload carries them
        const guildShrineResult = calculateGuildShrineScore(profileData);

        // The pricing context, read once before anything suspends.
        //
        // `getEnhancingParams()` with auto-detect on walks the *live* character's
        // loadout and enhancing level, and both of the calls below used to read
        // it for themselves. The combat pass awaits an enhancement worker batch
        // that can run for seconds on a long chain, so a character switch landing
        // in it had the skiller pass re-read the params and price the second half
        // of the same score object against the arriving character's kit — one
        // score, two enhancers. (`getEnhancingParams` memoises for a second, which
        // narrows the window and does not close it.) Reading it once here is also
        // simply correct: both halves of one score describe one setup.
        const pricingContext = {
            useHighEnhancementCost: config.getSetting('networth_highEnhancementUseCost'),
            minLevel: config.getSetting('networth_highEnhancementMinLevel') || 13,
            enhancementParams: getEnhancingParams(),
        };

        // Talisman prices are read here too, before anything suspends; the maths runs after the equipment passes
        const talismanPrices = profileData?.profile?.slottedTalismans?.length > 0 ? talismanPriceInputs() : null;

        // 3. Calculate Combat Equipment Score (async - runs first)
        const combatEquipmentResult = await calculateEquipmentScore(profileData, 'combat', pricingContext);

        // 4. Calculate Skiller Equipment Score (async - runs after combat completes)
        const skillerEquipmentResult = await calculateEquipmentScore(profileData, 'skiller', pricingContext);

        const talismanResult = await calculateTalismanScore(profileData, talismanPrices);

        // Shrine levels are shared on every profile, so a shrine's value belongs in
        // the score the same way house/ability/equipment do — combat shrines in the
        // combat total, skilling shrines in the skiller total.
        const combatTotalScore =
            houseResult.score +
            abilityResult.score +
            combatEquipmentResult.score +
            guildShrineResult.combat.score +
            talismanResult.combat.score;
        const skillerTotalScore =
            skillerEquipmentResult.score + guildShrineResult.skilling.score + talismanResult.skilling.score;

        return {
            // Combat score (house + ability + combat equipment)
            total: combatTotalScore,
            house: houseResult.score,
            ability: abilityResult.score,
            equipment: combatEquipmentResult.score,
            // Now folded into `total`/`skillerTotal` above (combat and skilling
            // halves respectively). Kept as its own field too, so a breakdown can
            // still show the shrine line and its unpriced token count.
            guildShrine: guildShrineResult.score,
            guildShrineTokens: guildShrineResult.tokens,
            // Guild credit costs nothing could convert into gold. The shrine
            // figures above are short by whatever those were worth, so a caller
            // showing them has to be able to say "at least this much" — the same
            // service `equipmentUnpriced` does for a piece nothing could price.
            guildShrineUnpricedCredits: guildShrineResult.unpricedCredits,
            // True whenever the profile carried shrine levels — your own always,
            // and now any shared profile the game exposes them on. False leaves
            // the line out rather than printing a zero for what cannot be seen.
            guildShrineKnown: guildShrineResult.known,
            guildShrineCombat: guildShrineResult.combat.score,
            guildShrineCombatTokens: guildShrineResult.combat.tokens,
            guildShrineCombatUnpricedCredits: guildShrineResult.combat.unpricedCredits,
            // False on a payload that sends no talismans at all, which is not the same as none slotted
            talismanKnown: talismanResult.known,
            talismanCombat: talismanResult.combat.score,
            skillerTalisman: talismanResult.skilling.score,
            // The game draws a profile's equipment tab only when the map is there, so a missing map is hidden gear
            equipmentHidden: Boolean(profileData.profile?.hideWearableItems) || !profileData.profile?.wearableItemMap,
            hasEquipmentData: combatEquipmentResult.hasEquipmentData,
            // How many equipped pieces nothing could put a price on. The score
            // is short by whatever they are worth, and a caller that wants to
            // say so needs the count rather than having to re-walk the breakdown
            equipmentUnpriced: combatEquipmentResult.unpricedItems,
            // Pieces priced from a recipe with an input nothing prices: counted at what is known, so a floor
            equipmentPartial: combatEquipmentResult.partialItems,
            // The combat total is short by something nothing could price: a piece, a recipe input, an ability
            // book, a guild credit or a talisman's orbs. A display says "at least" rather than present it as the
            // whole figure.
            incomplete:
                combatEquipmentResult.unpricedItems > 0 ||
                combatEquipmentResult.partialItems > 0 ||
                abilityResult.unpriced > 0 ||
                guildShrineResult.combat.unpricedCredits > 0 ||
                talismanResult.combat.incomplete > 0,
            breakdown: {
                houses: houseResult.breakdown,
                abilities: abilityResult.breakdown,
                equipment: combatEquipmentResult.breakdown,
                guildShrines: guildShrineResult.breakdown,
                guildShrinesCombat: guildShrineResult.combat.breakdown,
                talismans: talismanResult.combat.breakdown,
            },
            // Skiller score (skilling equipment only)
            skillerTotal: skillerTotalScore,
            skillerEquipment: skillerEquipmentResult.score,
            skillerEquipmentUnpriced: skillerEquipmentResult.unpricedItems,
            skillerEquipmentPartial: skillerEquipmentResult.partialItems,
            skillerIncomplete:
                skillerEquipmentResult.unpricedItems > 0 ||
                skillerEquipmentResult.partialItems > 0 ||
                guildShrineResult.skilling.unpricedCredits > 0 ||
                talismanResult.skilling.incomplete > 0,
            skillerGuildShrine: guildShrineResult.skilling.score,
            skillerGuildShrineTokens: guildShrineResult.skilling.tokens,
            skillerGuildShrineUnpricedCredits: guildShrineResult.skilling.unpricedCredits,
            skillerBreakdown: {
                equipment: skillerEquipmentResult.breakdown,
                guildShrines: guildShrineResult.skilling.breakdown,
                talismans: talismanResult.skilling.breakdown,
            },
        };
    } catch (error) {
        console.error('[CombatScore] Error calculating score:', error);
        return {
            total: 0,
            house: 0,
            ability: 0,
            equipment: 0,
            guildShrine: 0,
            guildShrineTokens: 0,
            guildShrineUnpricedCredits: 0,
            guildShrineKnown: false,
            guildShrineCombat: 0,
            guildShrineCombatTokens: 0,
            guildShrineCombatUnpricedCredits: 0,
            talismanKnown: false,
            talismanCombat: 0,
            skillerTalisman: 0,
            equipmentHidden: false,
            hasEquipmentData: false,
            equipmentUnpriced: 0,
            equipmentPartial: 0,
            incomplete: false,
            breakdown: {
                houses: [],
                abilities: [],
                equipment: [],
                guildShrines: [],
                guildShrinesCombat: [],
                talismans: [],
            },
            skillerTotal: 0,
            skillerEquipment: 0,
            skillerEquipmentUnpriced: 0,
            skillerEquipmentPartial: 0,
            skillerIncomplete: false,
            skillerGuildShrine: 0,
            skillerGuildShrineTokens: 0,
            skillerGuildShrineUnpricedCredits: 0,
            skillerBreakdown: { equipment: [], guildShrines: [], talismans: [] },
        };
    }
}

/** @type {WeakMap<Object, Map<string, Array<{action: Object, output: Object}>>>} actionDetailMap → item → producers */
const producerIndexes = new WeakMap();
const NO_PRODUCERS = Object.freeze([]);

/**
 * Every `{action, output}` pair that produces an item, in the order a scan of `actionDetailMap` meets
 * them. Built once per map object, so a new init_client_data rebuilds it and nothing has to invalidate.
 * @param {Object} gameData - init_client_data
 * @param {string} itemHrid - The item
 * @returns {ReadonlyArray<{action: Object, output: Object}>}
 */
function actionsProducing(gameData, itemHrid) {
    const map = gameData?.actionDetailMap;
    if (!map || typeof map !== 'object') return NO_PRODUCERS;
    let index = producerIndexes.get(map);
    if (!index) {
        index = new Map();
        for (const action of Object.values(map)) {
            if (!action?.outputItems) continue;
            for (const output of action.outputItems) {
                let list = index.get(output.itemHrid);
                if (!list) index.set(output.itemHrid, (list = []));
                list.push({ action, output });
            }
        }
        producerIndexes.set(map, index);
    }
    return index.get(itemHrid) ?? NO_PRODUCERS;
}

/**
 * Get market price for an item with crafting cost fallback, and whether that price is a floor.
 *
 * `partial` is true when the price came from a recipe in which some input (or the upgrade item) could
 * not be priced at all, so the figure is short by whatever that input is worth. A price is never
 * quietly built over a free input: the caller marks the score incomplete.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {{price: number, partial: boolean}} Price per item (always the ask, falling back to crafting cost)
 */
function marketPriceDetail(itemHrid, enhancementLevel = 0) {
    const gameData = dataManager.getInitClientData();

    // Try ask price first
    const askPrice = getItemPrice(itemHrid, { enhancementLevel, mode: 'ask', side: 'buy' });

    if (askPrice && askPrice > 0) {
        return { price: askPrice, partial: false };
    }

    // For base items (enhancement 0), try crafting cost fallback
    if (enhancementLevel === 0 && gameData) {
        // Every action that produces this item, in the map's order (the once-built index replaces
        // a scan of every action in the game per unpriced piece)
        for (const { action, output } of actionsProducing(gameData, itemHrid)) {
            // Found the crafting action, calculate material costs
            let inputCost = 0;
            let partial = false;

            // Add input items
            if (action.inputItems && action.inputItems.length > 0) {
                for (const input of action.inputItems) {
                    const inputPrice = marketPriceDetail(input.itemHrid, 0);
                    if (!(inputPrice.price > 0) || inputPrice.partial) partial = true;
                    inputCost += inputPrice.price * input.count;
                }
            }

            // Apply Artisan Tea reduction (0.9x) to input materials
            inputCost *= 0.9;

            // Add upgrade item cost (not affected by Artisan Tea)
            let upgradeCost = 0;
            if (action.upgradeItemHrid) {
                const upgradePrice = marketPriceDetail(action.upgradeItemHrid, 0);
                if (!(upgradePrice.price > 0) || upgradePrice.partial) partial = true;
                upgradeCost = upgradePrice.price;
            }

            const totalCost = inputCost + upgradeCost;

            // Divide by output count to get per-item cost
            const perItemCost = totalCost / (output.count || 1);

            if (perItemCost > 0) {
                return { price: perItemCost, partial };
            }
        }

        // A token cape has no ask and no recipe: its token price is what it costs, including as the
        // upgrade item of its refined version's recipe
        const tokenPrice = calculateTokenBasedItemValue(itemHrid);
        if (tokenPrice > 0) {
            return { price: tokenPrice, partial: false };
        }

        // Try shop cost as final fallback (for shop-only items)
        const shopCost = getShopCoinCost(itemHrid);
        if (shopCost > 0) {
            return { price: shopCost, partial: false };
        }
    }

    return { price: 0, partial: false };
}

/**
 * Get market price for an item with crafting cost fallback
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {number} Price per item (always uses ask price, falls back to crafting cost)
 */
function getMarketPriceWithFallback(itemHrid, enhancementLevel = 0) {
    return marketPriceDetail(itemHrid, enhancementLevel).price;
}

/**
 * Calculate house score from battle houses
 * @param {Object} profileData - Profile data
 * @returns {Object} {score, breakdown}
 */
function calculateHouseScore(profileData) {
    const characterHouseRooms = profileData.profile?.characterHouseRoomMap || {};

    const { totalCost, breakdown } = calculateBattleHousesCost(characterHouseRooms);

    // Convert to score (cost / 1 million)
    const score = totalCost / 1_000_000;

    // Format breakdown for display. `name`/`value` are what the profile popup
    // draws; `cost` and `level` ride alongside so a panel can order the lines by
    // what they are actually worth rather than by parsing a rounded string back
    // into a number.
    const formattedBreakdown = breakdown.map((house) => ({
        name: `${house.name} ${house.level}`,
        value: (house.cost / 1_000_000).toFixed(1),
        cost: house.cost,
        level: house.level,
    }));

    return { score, breakdown: formattedBreakdown };
}

/**
 * Calculate ability score from equipped abilities
 * @param {Object} profileData - Profile data
 * @returns {Object} {score, breakdown}
 */
function calculateAbilityScore(profileData) {
    // Use equippedAbilities (not characterAbilities) to match MCS behavior
    const equippedAbilities = profileData.profile?.equippedAbilities || [];

    let totalCost = 0;
    let unpricedAbilities = 0;
    const breakdown = [];

    for (const ability of equippedAbilities) {
        if (!ability.abilityHrid || ability.level === 0) continue;

        // A book nobody is selling has no price, and the old calculator called
        // that zero — which put an unpriceable ability at the *bottom* of a
        // score it should not have been contributing to silently at all.
        // Books are bought, so they cost the ask like the gear and houses in this score
        // (net worth keeps its own bid/ask midpoint).
        const priced = explainAbilityCost(ability.abilityHrid, ability.level, { side: 'ask' });
        const cost = priced?.total ?? null;
        const unpriced = cost === null;
        if (!unpriced) totalCost += cost;
        else unpricedAbilities += 1;

        // Format ability name for display
        const abilityName = ability.abilityHrid
            .replace('/abilities/', '')
            .split('_')
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');

        breakdown.push({
            name: `${abilityName} ${ability.level}`,
            value: unpriced ? 'no price' : (cost / 1_000_000).toFixed(1),
            cost: unpriced ? 0 : cost,
            unpriced,
            // How many books it would take, which is the part the market cannot
            // answer away — worth carrying even when the price is missing
            books: priced?.books ?? 0,
            // The book that teaches it, which is both what was priced and the
            // only icon an ability has
            hrid: ability.abilityHrid,
            itemHrid: ability.abilityHrid.replace('/abilities/', '/items/'),
            level: ability.level,
        });
    }

    // Convert to score (cost / 1 million)
    const score = totalCost / 1_000_000;

    // By cost rather than by `value`, which is now a string that is sometimes
    // 'no price' — and an unpriced row belongs at the bottom, not at NaN
    breakdown.sort((a, b) => b.cost - a.cost);

    return { score, breakdown, unpriced: unpricedAbilities };
}

/**
 * Value of the slotted talismans: for each, the cores that make it and the average orb spend to roll grades at least
 * as good, whatever its lines are (utils/talisman-worth.js). Combat talismans count in the combat score, skilling ones
 * in the skiller score.
 *
 * Cores are priced as any other item in the score. Orbs are priced at the ask, else at what their recipe costs, and
 * an orb with neither is not used; grades nothing priced can reach count at the cores alone, marked as a floor.
 *
 * Only the profile's own `slottedTalismans` is read. A payload without the field (a server without talismans) is
 * `known: false`, which draws no line; an empty list is a player with none slotted.
 *
 * @param {Object} profileData - Profile data
 * @param {Object|null} prices - From {@link talismanPriceInputs}
 * @returns {Promise<{known: boolean, combat: {score: number, incomplete: number, breakdown: Array<Object>},
 *   skilling: {score: number, incomplete: number, breakdown: Array<Object>}}>}
 */
async function calculateTalismanScore(profileData, prices) {
    const bucket = () => ({ score: 0, incomplete: 0, breakdown: [] });
    const result = { known: false, combat: bucket(), skilling: bucket() };
    const slotted = profileData?.profile?.slottedTalismans;
    if (!Array.isArray(slotted)) return result;
    result.known = true;

    const list = slotted.filter((t) => t?.slotIndex >= 1 && Array.isArray(t.modifiers));
    const pacer = createPacer();
    for (const talisman of [...list].sort((a, b) => a.slotIndex - b.slotIndex)) {
        const type = String(talisman.talismanTypeHrid || '')
            .split('/')
            .pop();
        if (type !== 'combat' && type !== 'skilling') continue;
        const worth = await worthOfTalisman(talisman, prices, pacer);
        const { grades } = worth;
        const unpriced = !(worth.cost > 0);
        const into = result[type];
        into.score += worth.cost / 1_000_000;
        if (worth.incomplete) into.incomplete += 1;
        const label = type === 'combat' ? 'Combat' : 'Skilling';
        into.breakdown.push({
            name: `${label} talisman ${grades.map((grade) => `G${grade}`).join(' ')}`,
            value: unpriced ? 'no price' : (worth.cost / 1_000_000).toFixed(1),
            cost: worth.cost,
            unpriced,
            partial: !unpriced && worth.incomplete,
            slot: talisman.slotIndex,
            // Two talismans can read the same, so the slot tells them apart
            key: `talisman-${type}-${talisman.slotIndex}`,
        });
    }
    result.combat.breakdown.sort((a, b) => b.cost - a.cost);
    result.skilling.breakdown.sort((a, b) => b.cost - a.cost);
    return result;
}

/**
 * One talisman's worth: the figure the score counts and the talisman tooltip shows.
 * @param {{modifiers: Array<{grade: number}>}} talisman - A talisman record
 * @param {Object} prices - From {@link talismanPriceInputs}
 * @param {{run: Function}} [pacer] - Shared across one score's talismans
 * @returns {Promise<{grades: number[], cost: number, incomplete: boolean}>} `grades` best first
 */
async function worthOfTalisman(talisman, prices, pacer) {
    const grades = talisman.modifiers
        .map((m) => m?.grade)
        .filter((grade) => Number.isFinite(grade))
        .sort((a, b) => b - a);
    return { grades, ...(await talismanWorth({ grades, ...prices, pacer })) };
}

/**
 * What one talisman costs to make, for a talisman on screen (the talisman tooltip reaches this over the bundle
 * bridge). No slot or type is needed: a chat link's record has neither an id nor a slot.
 * @param {{modifiers: Array<{grade: number}>}} talisman - A talisman record
 * @returns {Promise<{cost: number, incomplete: boolean}|null>} Null when nothing about it has a price
 */
export async function talismanCostToMake(talisman) {
    if (!Array.isArray(talisman?.modifiers) || talisman.modifiers.length === 0) return null;
    const { cost, incomplete } = await worthOfTalisman(talisman, talismanPriceInputs());
    return cost > 0 ? { cost, incomplete } : null;
}

/**
 * The coin figures a talisman's worth is built from, read once per score.
 * @returns {Object} The price half of `talismanWorth`'s input
 */
function talismanPriceInputs() {
    const info = dataManager.getInitClientData()?.talismanInfo;
    const maxGrade = Number(info?.maxGrade) || 6;
    const maxLines = Number(info?.maxModifierCount) || 4;
    const coreCosts = {};
    for (let lines = 1; lines <= maxLines; lines++) {
        let cost = 0;
        let complete = Boolean(info?.createInputItemHrid);
        for (const [hrid, count] of Object.entries(freshCores(info, lines))) {
            const price = marketPriceDetail(hrid, 0);
            if (!(price.price > 0) || price.partial) complete = false;
            cost += price.price * count;
        }
        coreCosts[lines] = { cost, complete };
    }

    // Focus and Exchange move only types, which the worth ignores, so they are neither priced nor used
    const rerollInputMap = Object.fromEntries(
        Object.entries(info?.rerollInputMap || {}).filter(([, input]) =>
            [REROLL_MODES.full, REROLL_MODES.randomLines, REROLL_MODES.gradeShift].includes(input?.modeHrid)
        )
    );
    const bindingHrid = info?.lockInputItemHrid || '';
    const orbs = [...Object.keys(rerollInputMap), ...(bindingHrid ? [bindingHrid] : [])];
    const atAsk = (hrid, options) => getItemPriceInfo(hrid, { ...options, mode: 'ask' });
    const orbPrices = orbCoinPrices(orbs, atAsk, (hrid, options) =>
        orbRecipeCost(hrid, {
            ...options,
            // An ingredient nobody sells counts at its usual price: without it an unlisted orb would drop out, and the
            // worth would jump to a route without that orb
            priceInput: (input) => estimatedInputPrice(input, atAsk),
            // The flat Artisan Tea cut the score's crafting fallback uses, not the viewer's own tea
            artisanBonus: () => 0.1,
        })
    );
    return { coreCosts, orbPrices, rerollInputMap, bindingHrid, maxGrade, maxLines };
}

/**
 * Value of the guild shrine levels a character has bought.
 *
 * A shrine level is paid for in guild credits and guild tokens. The credits have
 * a gold value — the cheapest tradeable items that convert into them, the same
 * rate the guild exchange table quotes — so the levels bought so far can be
 * valued the way houses and abilities are. The tokens cannot: nothing converts
 * into them, so they are returned as a count and left out of the score rather
 * than given an invented price.
 *
 * Only scored when the payload carries the levels. A shared profile does not, and
 * reading the current character's shrines while showing somebody else's card
 * would put your guild's investment on their score. `known` says which of those
 * two happened, so a display can leave the line out entirely rather than print a
 * zero that reads as "this player has bought nothing".
 *
 * The split into combat and skilling follows the game's own `isCombat` flag on
 * each buff rather than a list of shrine names: Force sells both a combat buff
 * and a skilling one, and only the flag tells them apart.
 *
 * @param {Object} profileData - Profile data
 * @returns {{known: boolean, score: number, tokens: number, unpricedCredits: number, breakdown: Array<Object>,
 *   combat: {score: number, tokens: number, unpricedCredits: number, breakdown: Array<Object>},
 *   skilling: {score: number, tokens: number, unpricedCredits: number, breakdown: Array<Object>}}}
 */
function calculateGuildShrineScore(profileData) {
    const emptyBucket = () => ({ score: 0, tokens: 0, unpricedCredits: 0, breakdown: [] });
    const unknown = { known: false, ...emptyBucket(), combat: emptyBucket(), skilling: emptyBucket() };

    // Your own profile carries `characterGuildBuffMap` ({ hrid: { level } }); a
    // shared profile now carries `guildBuffLevelMap` ({ hrid: level }) — the game
    // exposes every player's shrine levels on their profile. Either is a real
    // reading; the level is normalised out of both shapes in the loop below.
    const ownMap = profileData?.profile?.characterGuildBuffMap;
    const sharedMap = profileData?.profile?.guildBuffLevelMap;
    const buffMap = ownMap && Object.keys(ownMap).length > 0 ? ownMap : sharedMap;
    const gameData = dataManager.getInitClientData();
    const detailMap = gameData?.guildBuffDetailMap;
    // An empty map is not a reading: shrine levels ride on guild traffic that
    // may never arrive, and `{}` is what a character looks like before it does
    if (!buffMap || Object.keys(buffMap).length === 0 || !detailMap) return unknown;

    // Built once and shared: every level of every shrine prices the same credits
    const goldPerCredit = buildGoldPerCredit('ask', { side: 'buy' });

    let totalCost = 0;
    let totalTokens = 0;
    const breakdown = [];
    const combat = { cost: 0, tokens: 0, unpricedCredits: 0, breakdown: [] };
    const skilling = { cost: 0, tokens: 0, unpricedCredits: 0, breakdown: [] };
    let totalUnpricedCredits = 0;

    for (const [buffHrid, entry] of Object.entries(buffMap)) {
        const level = Math.max(0, Math.floor(Number(typeof entry === 'number' ? entry : entry?.level) || 0));
        const detail = detailMap[buffHrid];
        if (!detail || level <= 0) continue;

        let cost = 0;
        let tokens = 0;
        let unpricedCredits = 0;
        for (let step = 1; step <= level; step++) {
            const levelCost = detail.levelCosts?.[String(step)];
            if (!levelCost) continue;
            tokens += Math.max(0, Math.floor(Number(levelCost.guildTokenCost) || 0));
            // An unpriced credit contributes nothing rather than blocking the
            // whole score: this is a running total of what was invested, and one
            // credit type without a conversion should not blank the other four.
            // It is counted, though — `priceGuildCreditCosts` reports what it
            // could not price precisely so a caller does not present a short
            // total as a complete one, the way the gear and ability scores flag
            // an unpriced piece rather than dropping it.
            const { lines } = priceGuildCreditCosts(levelCost.creditCosts, { goldPerCredit, side: 'buy' });
            for (const line of lines) {
                if (line.gold === null) unpricedCredits += 1;
                else cost += line.gold || 0;
            }
        }

        totalCost += cost;
        totalTokens += tokens;
        totalUnpricedCredits += unpricedCredits;

        const name = (detail.shrineHrid || buffHrid)
            .split('/')
            .pop()
            .split('_')
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');
        const row = {
            name: `${name} ${level}`,
            value: (cost / 1_000_000).toFixed(1),
            cost,
            hrid: buffHrid,
            level,
            // Kept per shrine as well as in the totals: a shrine whose gold value
            // is small may still be where most of the tokens went
            tokens,
            // How many credit costs on the way to this level nothing could
            // convert into gold. The row's own figure is short by whatever they
            // were worth, so it is a floor rather than a price.
            unpricedCredits,
            partial: unpricedCredits > 0,
        };
        breakdown.push(row);

        const bucket = detail.isCombat ? combat : skilling;
        bucket.cost += cost;
        bucket.tokens += tokens;
        bucket.unpricedCredits += unpricedCredits;
        bucket.breakdown.push(row);
    }

    const byValue = (a, b) => parseFloat(b.value) - parseFloat(a.value);
    breakdown.sort(byValue);
    combat.breakdown.sort(byValue);
    skilling.breakdown.sort(byValue);

    return {
        known: true,
        score: totalCost / 1_000_000,
        tokens: totalTokens,
        unpricedCredits: totalUnpricedCredits,
        breakdown,
        combat: {
            score: combat.cost / 1_000_000,
            tokens: combat.tokens,
            unpricedCredits: combat.unpricedCredits,
            breakdown: combat.breakdown,
        },
        skilling: {
            score: skilling.cost / 1_000_000,
            tokens: skilling.tokens,
            unpricedCredits: skilling.unpricedCredits,
            breakdown: skilling.breakdown,
        },
    };
}

/**
 * Calculate token-based item value for untradeable back slot items
 * @param {string} itemHrid - Item HRID
 * @returns {number} Item value in coins (0 if not a token-based item)
 */
function calculateTokenBasedItemValue(itemHrid) {
    const capeData = CAPE_ITEM_TOKEN_DATA[itemHrid];
    if (!capeData) {
        return 0; // Not a token-based item
    }

    // Find the best value per token from shop items
    let bestValuePerToken = 0;
    for (const shopItem of capeData.tokenShopItems) {
        // Use ask price for shop items (instant buy cost)
        const shopItemPrice = getItemPrice(shopItem.hrid, { mode: 'ask', side: 'buy' }) || 0;
        if (shopItemPrice > 0) {
            const valuePerToken = shopItemPrice / shopItem.cost;
            if (valuePerToken > bestValuePerToken) {
                bestValuePerToken = valuePerToken;
            }
        }
    }

    // Calculate total item value: best value per token × token cost
    return bestValuePerToken * capeData.tokenCost;
}

/**
 * Calculate equipment score from equipped items
 * @param {Object} profileData - Profile data
 * @param {string} scoreType - 'combat' or 'skiller'
 * @param {Object} [context] - The pricing context `calculateCombatScore` took before it
 *   suspended: `{useHighEnhancementCost, minLevel, enhancementParams}`. Handed in rather
 *   than read here so both passes of one score price against one character's kit.
 * @returns {Promise<Object>} {score, breakdown, hasEquipmentData}
 */
async function calculateEquipmentScore(profileData, scoreType = 'combat', context = null) {
    const equippedItems = profileData.profile?.wearableItemMap || {};
    const hideEquipment = profileData.profile?.hideWearableItems || false;

    // Check if equipment data is actually available
    // If wearableItemMap is populated, calculate score even if hideEquipment is true
    // (This happens when viewing party members - game sends equipment data despite privacy setting)
    const hasEquipmentData = Object.keys(equippedItems).length > 0;

    // If equipment is hidden AND no data available, return 0
    if (hideEquipment && !hasEquipmentData) {
        return { score: 0, breakdown: [], hasEquipmentData: false, unpricedItems: 0, partialItems: 0 };
    }

    const gameData = dataManager.getInitClientData();
    if (!gameData) return { score: 0, breakdown: [], hasEquipmentData: false, unpricedItems: 0, partialItems: 0 };

    const useHighEnhancementCost = context
        ? context.useHighEnhancementCost
        : config.getSetting('networth_highEnhancementUseCost');
    const minLevel = context ? context.minLevel : config.getSetting('networth_highEnhancementMinLevel') || 13;
    const enhancementParams = context ? context.enhancementParams : getEnhancingParams();

    // Phase 1: Collect items and identify which need worker calculations
    const itemsToProcess = [];
    const workerTasks = [];

    for (const [slot, itemData] of Object.entries(equippedItems)) {
        if (!itemData?.itemHrid) continue;

        const itemHrid = itemData.itemHrid;
        const itemDetails = gameData.itemDetailMap[itemHrid];
        if (!itemDetails) continue;

        // Categorize item by skill requirements
        const category = categorizeEquipmentItem(slot, itemDetails.equipmentDetail);

        // Filter by score type
        if (scoreType === 'combat' && !category.combat) continue;
        if (scoreType === 'skiller' && !category.skiller) continue;

        const enhancementLevel = itemData.enhancementLevel || 0;
        const itemLevel = itemDetails.itemLevel || 1;

        itemsToProcess.push({
            itemHrid,
            // Which slot it came out of, carried through so a breakdown can say
            // where on the character the cost sits — two rings priced the same
            // are otherwise two identical lines
            slot,
            enhancementLevel,
            itemDetails,
            itemLevel,
            needsEnhancementCalc: false,
            subLevelTasks: [],
        });

        // Check if this item needs enhancement calculation via worker
        const tokenValue = calculateTokenBasedItemValue(itemHrid);
        const last = itemsToProcess[itemsToProcess.length - 1];
        if (tokenValue > 0) {
            // An untradeable token cape is worth its token price at +0 and the enhancing on top of it
            // at +N, as net worth costs it: the token price is the base of the run
            if (enhancementLevel >= 1) {
                last.needsEnhancementCalc = true;
                last.subLevelTasks = queueEnhancementTasks(workerTasks, enhancementParams, itemLevel, enhancementLevel);
            }
        } else if (enhancementLevel >= 1 && useHighEnhancementCost && enhancementLevel >= minLevel) {
            // High enhancement mode - calculate cost for all sub-levels (needed for mirror optimization)
            last.needsEnhancementCalc = true;
            last.subLevelTasks = queueEnhancementTasks(workerTasks, enhancementParams, itemLevel, enhancementLevel);
        } else if (enhancementLevel > 1) {
            // Check market price first
            const marketPrice = getMarketPriceWithFallback(itemHrid, enhancementLevel);
            if (!marketPrice || marketPrice === 0) {
                // No market data - calculate cost for all sub-levels (needed for mirror optimization)
                last.needsEnhancementCalc = true;
                last.subLevelTasks = queueEnhancementTasks(workerTasks, enhancementParams, itemLevel, enhancementLevel);
            }
        }
    }

    // Phase 2: Execute all worker tasks in parallel
    let workerResults = [];
    if (workerTasks.length > 0) {
        try {
            workerResults = await calculateEnhancementBatch(workerTasks);
        } catch (error) {
            console.warn('[ScoreCalculator] Enhancement batch worker failed, using fallback pricing:', error);
        }
    }

    // Phase 3: Calculate costs using worker results
    let totalValue = 0;
    let unpricedItems = 0;
    let partialItems = 0;
    const breakdown = [];
    // Hand the browser a frame between items once a slice has run long, so a heavily enhanced
    // loadout never holds the main thread for one long task. Each item is priced whole inside one
    // slice; the callers re-check their own generation once the score comes back, so a switch
    // landing in a yield discards the result rather than drawing it.
    let sliceStart = performance.now();

    for (const item of itemsToProcess) {
        if (performance.now() - sliceStart > YIELD_SLICE_MS) {
            await yieldToBrowser();
            sliceStart = performance.now();
        }
        let itemCost = 0;
        // The figure is a floor: part of a recipe it was built from had no price
        let itemPartial = false;

        // A token cape's token price; at +0 that is the whole value, above it the base of the enhancing run
        const tokenValue = calculateTokenBasedItemValue(item.itemHrid);
        if (tokenValue > 0 && !(item.needsEnhancementCalc && item.subLevelTasks.length > 0)) {
            itemCost = tokenValue;
        } else if (item.needsEnhancementCalc && item.subLevelTasks.length > 0) {
            // Build targetCosts[0..N], matching tooltip's calculateEnhancementPath. Inputs are priced by the
            // shared enhancement rule; one nothing can price makes the piece unpriced (itemCost stays 0
            // and the row says "no price"), never a cheaper piece with a free input
            //
            // Every input is priced once per item here, not once per strategy per sub-level: none of
            // them depends on the strategy or the level, and a +20 piece has 210 strategies. Each price
            // walks the resolver (and the shop map), so re-pricing per strategy froze the page for
            // seconds on a heavily enhanced profile.
            // A refined token cape starts from its refinement bill on the token cape, not the cape setting's base
            const copyHrid = unrefinedBaseOf(item.itemHrid);
            const refined = copyHrid && CAPE_ITEM_TOKEN_DATA[copyHrid] ? marketPriceDetail(item.itemHrid, 0) : null;
            const baseOverride = tokenValue > 0 ? tokenValue : refined?.price > 0 ? refined.price : null;
            if (refined?.price > 0 && refined.partial) itemPartial = true;
            const inputs = priceEnhancementInputs(item.itemHrid, item.itemDetails, baseOverride);
            const basePrice = inputs.basePrice;
            const targetCosts = [basePrice ?? 0]; // level 0 = base item
            const enhancementUnpriced = !(basePrice > 0) || isMaterialBillUnpriced(inputs.materials);
            for (let subLevel = 1; subLevel <= item.enhancementLevel && !enhancementUnpriced; subLevel++) {
                const { workerStartIndex, strategies } = item.subLevelTasks[subLevel - 1];
                let minCost = null;
                for (let s = 0; s < strategies.length; s++) {
                    const wr = workerResults[workerStartIndex + s];
                    if (!wr || !wr.attempts) continue;
                    const cost = calculateEnhancementCostFromWorkerResult(inputs, strategies[s], wr);
                    if (cost === null) continue;
                    if (minCost === null || cost < minCost) minCost = cost;
                }
                // No strategy could be costed: either the worker had nothing, or every one needed an
                // input nobody prices. The base item is the floor the tooltip falls back to
                targetCosts.push(minCost ?? basePrice);
                // The piece's own level fell back to the base item: the enhancing it stands in for is left out
                if (subLevel === item.enhancementLevel && minCost === null) itemPartial = true;
            }
            if (!enhancementUnpriced) {
                // Apply Philosopher's Mirror optimization — literally the tooltip's pass, so the two
                // cannot drift (it starts at +3: the game will not mirror an item below +2)
                // A refined piece is mirrored with plain copies of its unrefined base: the route is compared with
                // the copy lineage priced in place, exactly as the tooltip and the net-worth worker do
                const copyPrice = copyHrid
                    ? calculateTokenBasedItemValue(copyHrid) || priceBase(copyHrid, ASK).price || 0
                    : 0;
                const copyCosts =
                    copyPrice > 0
                        ? targetCosts.map((cost, level) =>
                              level === 0 ? copyPrice : Math.max(0, cost - targetCosts[0]) + copyPrice
                          )
                        : null;
                applyMirrorOptimization(
                    targetCosts,
                    priceMirror(ASK).price || 0,
                    blessedMirrorChance(enhancementParams),
                    copyCosts
                );
            }
            itemCost = enhancementUnpriced ? 0 : targetCosts[item.enhancementLevel];
        } else {
            // Use market price (already checked or not needed)
            let detail = marketPriceDetail(item.itemHrid, item.enhancementLevel);
            let standsInForLevel = false;
            // No market price at this level: the base item stands in. For a +N piece that is a floor, since the
            // enhancing it stands in for is left out
            if (!(detail.price > 0)) {
                detail = marketPriceDetail(item.itemHrid, 0);
                standsInForLevel = item.enhancementLevel > 0;
            }
            itemCost = detail.price;
            itemPartial = detail.partial || (standsInForLevel && detail.price > 0);
        }

        // Nothing priced it: no ask, no craftable recipe, no shop line, no token
        // table. The score still moves by nothing — there is no figure to add —
        // but the row must not vanish. An equipped piece silently dropped from
        // the breakdown reads as a character wearing one item fewer, and a total
        // built over it reads as complete when it is short by whatever that
        // piece is worth. The same refusal the ability score already makes.
        const unpriced = !(itemCost > 0);
        if (unpriced) unpricedItems += 1;
        else {
            totalValue += itemCost;
            if (itemPartial) partialItems += 1;
        }

        // Format item name for display
        const itemName = item.itemDetails.name || item.itemHrid.replace('/items/', '');
        const displayName = item.enhancementLevel > 0 ? `${itemName} +${item.enhancementLevel}` : itemName;

        // A priced item worth under 0.05M rounds to "0.0" and is left out: the
        // breakdown is denominated in millions and a column of zeroes says
        // nothing. An *unpriced* one is kept, because "no price" is the claim.
        const formattedValue = unpriced ? 'no price' : (itemCost / 1_000_000).toFixed(1);
        if (unpriced || formattedValue !== '0.0') {
            breakdown.push({
                name: displayName,
                value: formattedValue,
                cost: unpriced ? 0 : itemCost,
                unpriced,
                // Built from a recipe with an input nothing prices: counted at what is known, so a floor
                partial: !unpriced && itemPartial,
                itemHrid: item.itemHrid,
                slot: item.slot,
                enhancementLevel: item.enhancementLevel,
            });
        }
    }

    // Convert to score (value / 1 million)
    const score = totalValue / 1_000_000;

    // By cost rather than by `value`, which is now a string that is sometimes
    // 'no price' — the same reason the ability breakdown sorts this way, and an
    // unpriced row belongs at the bottom rather than at NaN
    breakdown.sort((a, b) => b.cost - a.cost);

    return { score, breakdown, hasEquipmentData, unpricedItems, partialItems };
}

/**
 * Queue the enhancement simulations one piece needs: every strategy at every sub-level up to its own
 * (the mirror optimization compares them all).
 * @param {Array<Object>} workerTasks - The batch being built (appended to)
 * @param {Object} enhancementParams - The pricing context's enhancing setup
 * @param {number} itemLevel - The item's level
 * @param {number} enhancementLevel - Its enhancement level
 * @returns {Array<{workerStartIndex: number, strategies: number[]}>} Where each sub-level's results land
 */
function queueEnhancementTasks(workerTasks, enhancementParams, itemLevel, enhancementLevel) {
    const subLevelTasks = [];
    for (let subLevel = 1; subLevel <= enhancementLevel; subLevel++) {
        const strategies = [0];
        for (let pf = 2; pf <= subLevel; pf++) strategies.push(pf);
        const levelStartIndex = workerTasks.length;
        for (const protectFrom of strategies) {
            workerTasks.push({
                enhancingLevel: enhancementParams.enhancingLevel,
                toolBonus: enhancementParams.toolBonus || 0,
                speedBonus: enhancementParams.speedBonus || 0,
                itemLevel,
                targetLevel: subLevel,
                protectFrom,
                blessedTea: enhancementParams.teas.blessed,
                guzzlingBonus: enhancementParams.guzzlingBonus,
                // The live double-jump chance from item data; omitting it made the
                // worker fall back to the stock 1% while every main-thread sweep
                // (tooltip, savings card) runs on the real figure
                blessedTeaBonus: enhancementParams.blessedTeaBonus,
                // The viewer's own Conservation: the bench is the viewer's, and the protections priced are never a Mirror
                conservation: enhancementParams.conservation,
            });
        }
        subLevelTasks.push({ workerStartIndex: levelStartIndex, strategies });
    }
    return subLevelTasks;
}

/** A bill with a missing or partial (craft-priced with an unpriced input) material is not a complete price */
function isMaterialBillUnpriced(materials) {
    return Boolean(materials.hasMissingPrices || materials.hasPartialPrices);
}

/**
 * The inputs of one item's enhancing run, priced once for every strategy and sub-level of it.
 *
 * The base copy, the per-attempt material bill and the protection item depend only on the item and
 * the side (always the ask here), never on the strategy or the level being costed, so they are read
 * once per item per scoring pass. The material bill is skipped when the base is unpriced (the piece
 * is unpriced then whatever it costs), and protection is read on first use, so a piece whose
 * strategies never spend protection never prices it.
 * @param {string} itemHrid - Item HRID
 * @param {Object} itemDetails - Its item details
 * @param {number|null} [baseOverride] - The base's price when the market has none (an untradeable token cape's
 *   token price)
 * @returns {{itemHrid: string, itemDetails: Object, basePrice: number|null, materials: Object|null,
 *   protection: function(): Object}}
 */
function priceEnhancementInputs(itemHrid, itemDetails, baseOverride = null) {
    const basePrice = baseOverride ?? priceBase(itemHrid, ASK).price;
    const materials = basePrice > 0 ? perAttemptMaterialCost(itemDetails, ASK) : null;
    let protection = null;
    return {
        itemHrid,
        itemDetails,
        basePrice,
        materials,
        protection: () => {
            if (protection === null) protection = priceProtection(itemHrid, ASK);
            return protection;
        },
    };
}

/**
 * Calculate total enhancement cost from worker result
 * Matches tooltip-enhancement.js calculateTotalCost() exactly: every input is priced by the shared
 * enhancement input rule (see utils/enhancement-input-pricing.js).
 * @param {Object} inputs - The item's priced inputs, from {@link priceEnhancementInputs}
 * @param {number} protectFrom - Protection threshold used in this calculation
 * @param {Object} workerResult - Worker calculation result
 * @returns {number|null} Total cost (base item + materials + protection), or null when an input
 *   the strategy needs could not be priced - unpriced, not cheap
 */
function calculateEnhancementCostFromWorkerResult(inputs, protectFrom, workerResult) {
    if (!inputs.itemDetails?.enhancementCosts) return null;

    const baseItemCost = inputs.basePrice;
    if (!(baseItemCost > 0)) return null;

    // Material cost per attempt: a material nobody prices is a partial bill, not a cheaper run
    const materials = inputs.materials;
    if (!materials || isMaterialBillUnpriced(materials)) return null;

    // Total material cost = per-action cost × total expected attempts
    const materialCost = materials.cost * workerResult.attempts;

    // Protection cost using actual cheapest protection price; a protected strategy with nothing to
    // protect with is not offered at all, rather than offered free
    let protectionCost = 0;
    if (protectFrom > 0 && workerResult.protectionCount > 0) {
        const protectionInfo = inputs.protection();
        if (protectionInfo.unpriced) return null;
        protectionCost = protectionInfo.price * workerResult.protectionCount;
    }

    return baseItemCost + materialCost + protectionCost;
}
