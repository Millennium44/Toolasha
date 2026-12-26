/**
 * Skilling Optimizer Engine
 * Per-slot independent optimization: for each equipment slot, finds the best item
 * at each enhancement breakpoint. Uses the same breakpoint tables as the combat
 * upgrade advisor.
 */

import dataManager from '../../core/data-manager.js';
import {
    scoreEquipmentSetup,
    findOptimalTeas,
    getDrinkSlotCount,
    getSkillActionsForDisplay,
    calculateSkillPerformance,
    skillGoldHasUnpricedMaterials,
    resolveActiveAlchemyItemContext,
    isAlchemyContextApplicable,
} from '../../utils/tea-optimizer.js';
import { resolveItemPrice, outputTaxRate } from '../../utils/profit-helpers.js';
import { getItemPrice } from '../../utils/market-data.js';
import { calculateDirectEnhancementCost } from '../combat-sim/direct-enhancement-cost.js';
import { breakpointsFor } from '../../utils/enhancement-breakpoints.js';
import { capProfitRateCached, sellsFromProfitData } from '../../utils/liquidity-cap.js';
import { buysFromProfitData } from '../../utils/alchemy-buys.js';
import { attachTalismanBonuses, talismanBonusesOf } from '../../utils/talisman-bonuses.js';

export { getSkillActionsForDisplay, calculateSkillPerformance, findOptimalTeas, resolveActiveAlchemyItemContext };

// Equipment type → item location mapping (two_hand maps to main_hand slot)
const EQUIPMENT_TYPE_TO_LOCATION = {
    '/equipment_types/back': '/item_locations/back',
    '/equipment_types/head': '/item_locations/head',
    '/equipment_types/trinket': '/item_locations/trinket',
    '/equipment_types/main_hand': '/item_locations/main_hand',
    '/equipment_types/two_hand': '/item_locations/main_hand',
    '/equipment_types/body': '/item_locations/body',
    '/equipment_types/off_hand': '/item_locations/off_hand',
    '/equipment_types/hands': '/item_locations/hands',
    '/equipment_types/legs': '/item_locations/legs',
    '/equipment_types/pouch': '/item_locations/pouch',
    '/equipment_types/feet': '/item_locations/feet',
    '/equipment_types/neck': '/item_locations/neck',
    '/equipment_types/earrings': '/item_locations/earrings',
    '/equipment_types/ring': '/item_locations/ring',
    '/equipment_types/charm': '/item_locations/charm',
    // Skill-specific tool slots
    '/equipment_types/milking_tool': '/item_locations/milking_tool',
    '/equipment_types/foraging_tool': '/item_locations/foraging_tool',
    '/equipment_types/woodcutting_tool': '/item_locations/woodcutting_tool',
    '/equipment_types/cheesesmithing_tool': '/item_locations/cheesesmithing_tool',
    '/equipment_types/crafting_tool': '/item_locations/crafting_tool',
    '/equipment_types/tailoring_tool': '/item_locations/tailoring_tool',
    '/equipment_types/cooking_tool': '/item_locations/cooking_tool',
    '/equipment_types/brewing_tool': '/item_locations/brewing_tool',
    '/equipment_types/alchemy_tool': '/item_locations/alchemy_tool',
};

// Build reverse map: location → [equipment types]
const LOCATION_TO_EQUIPMENT_TYPES = {};
for (const [eqType, loc] of Object.entries(EQUIPMENT_TYPE_TO_LOCATION)) {
    if (!LOCATION_TO_EQUIPMENT_TYPES[loc]) LOCATION_TO_EQUIPMENT_TYPES[loc] = [];
    LOCATION_TO_EQUIPMENT_TYPES[loc].push(eqType);
}

const JEWELRY_LOCATIONS = new Set(['/item_locations/neck', '/item_locations/ring', '/item_locations/earrings']);

export const SKILLING_LOCATIONS = [
    // Skill-specific tools (shown first)
    '/item_locations/milking_tool',
    '/item_locations/foraging_tool',
    '/item_locations/woodcutting_tool',
    '/item_locations/cheesesmithing_tool',
    '/item_locations/crafting_tool',
    '/item_locations/tailoring_tool',
    '/item_locations/cooking_tool',
    '/item_locations/brewing_tool',
    '/item_locations/alchemy_tool',
    // General equipment slots
    '/item_locations/main_hand',
    '/item_locations/off_hand',
    '/item_locations/head',
    '/item_locations/body',
    '/item_locations/legs',
    '/item_locations/hands',
    '/item_locations/feet',
    '/item_locations/back',
    '/item_locations/neck',
    '/item_locations/ring',
    '/item_locations/earrings',
    '/item_locations/trinket',
    '/item_locations/pouch',
    '/item_locations/charm',
];

export const SLOT_DISPLAY_NAMES = {
    '/item_locations/milking_tool': 'Milking Tool',
    '/item_locations/foraging_tool': 'Foraging Tool',
    '/item_locations/woodcutting_tool': 'Woodcutting Tool',
    '/item_locations/cheesesmithing_tool': 'Cheesesmithing Tool',
    '/item_locations/crafting_tool': 'Crafting Tool',
    '/item_locations/tailoring_tool': 'Tailoring Tool',
    '/item_locations/cooking_tool': 'Cooking Tool',
    '/item_locations/brewing_tool': 'Brewing Tool',
    '/item_locations/alchemy_tool': 'Alchemy Tool',
    '/item_locations/main_hand': 'Main Hand',
    '/item_locations/off_hand': 'Off Hand',
    '/item_locations/head': 'Head',
    '/item_locations/body': 'Body',
    '/item_locations/legs': 'Legs',
    '/item_locations/hands': 'Hands',
    '/item_locations/feet': 'Feet',
    '/item_locations/back': 'Back',
    '/item_locations/neck': 'Neck',
    '/item_locations/ring': 'Ring',
    '/item_locations/earrings': 'Earrings',
    '/item_locations/trinket': 'Trinket',
    '/item_locations/pouch': 'Pouch',
    '/item_locations/charm': 'Charm',
};

export const SKILL_TOOL_LOCATION = {
    Milking: '/item_locations/milking_tool',
    Foraging: '/item_locations/foraging_tool',
    Woodcutting: '/item_locations/woodcutting_tool',
    Cheesesmithing: '/item_locations/cheesesmithing_tool',
    Crafting: '/item_locations/crafting_tool',
    Tailoring: '/item_locations/tailoring_tool',
    Cooking: '/item_locations/cooking_tool',
    Brewing: '/item_locations/brewing_tool',
    Alchemy: '/item_locations/alchemy_tool',
};

const GATHERING_SKILLS = new Set(['milking', 'foraging', 'woodcutting']);

export const SKILL_NAMES = [
    'Milking',
    'Foraging',
    'Woodcutting',
    'Cheesesmithing',
    'Crafting',
    'Tailoring',
    'Cooking',
    'Brewing',
    'Alchemy',
];

/**
 * Get the player's current level for a skill.
 * @param {string} skillName
 * @returns {number}
 */
export function getPlayerSkillLevel(skillName) {
    const skills = dataManager.getSkills();
    const skillHrid = `/skills/${skillName.toLowerCase()}`;
    return skills?.find((s) => s.skillHrid === skillHrid)?.level ?? 1;
}

/**
 * Get breakpoints for a location/item combination.
 * @param {string} locationHrid
 * @param {string} itemHrid
 * @returns {number[]}
 */
function getBreakpoints(locationHrid, itemHrid) {
    return breakpointsFor(itemHrid, {
        isJewelry: JEWELRY_LOCATIONS.has(locationHrid),
        isBack: locationHrid === '/item_locations/back',
    });
}

/**
 * Build a map of all player skill levels, with the target skill overridden.
 * @param {string} skillName
 * @param {number} overrideLevel
 * @returns {Map<string, number>}
 */
function buildPlayerLevelMap(skillName, overrideLevel) {
    const skills = dataManager.getSkills() || [];
    const map = new Map(skills.map((s) => [s.skillHrid, s.level]));
    map.set(`/skills/${skillName.toLowerCase()}`, overrideLevel);
    return map;
}

/**
 * Check if the player meets all level requirements for an item.
 * @param {Object} itemDetail
 * @param {Map<string, number>} playerLevels
 * @returns {boolean}
 */
function meetsLevelRequirements(itemDetail, playerLevels) {
    for (const req of itemDetail.equipmentDetail?.levelRequirements || []) {
        if (!req.skillHrid) continue;
        const playerLevel = playerLevels.get(req.skillHrid) ?? 1;
        if (playerLevel < req.level) return false;
    }
    return true;
}

/**
 * Build the set of noncombatStats field names that are relevant to a skill.
 * @param {string} skillName
 * @returns {Set<string>}
 */
function getRelevantStatsForSkill(skillName) {
    const key = skillName.toLowerCase();
    const fields = new Set([
        `${key}Speed`,
        `${key}Efficiency`,
        `${key}RareFind`,
        'skillingSpeed',
        'skillingEfficiency',
        'skillingRareFind',
        'skillingEssenceFind',
        // Experience (charms, Necklace of Wisdom, capes) and what makes teas stronger (Guzzling Pouch)
        `${key}Experience`,
        'skillingExperience',
        'drinkConcentration',
    ]);
    if (GATHERING_SKILLS.has(key)) fields.add('gatheringQuantity');
    return fields;
}

/**
 * Whether wearing an item can change a skill's figures: a stat the skill reads, or a pouch's extra drink slots.
 * @param {Object} detail - Item detail
 * @param {Set<string>} relevantStats - From {@link getRelevantStatsForSkill}
 * @returns {boolean}
 */
function affectsSkill(detail, relevantStats) {
    const { noncombatStats, combatStats } = detail?.equipmentDetail || {};
    if (combatStats?.drinkSlots > 0) return true;
    return Object.entries(noncombatStats || {}).some(([field, value]) => value > 0 && relevantStats.has(field));
}

/**
 * Whether an item does anything for a skill.
 * @param {string} itemHrid
 * @param {string} skillName
 * @returns {boolean}
 */
export function helpsSkill(itemHrid, skillName) {
    const detail = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
    return affectsSkill(detail, getRelevantStatsForSkill(skillName));
}

/**
 * Get the equipment candidates for a slot: what the player can equip and what can change the skill's figures. An
 * item that changes nothing scores exactly what the slot scores without it, so leaving it out only saves time.
 * @param {string} locationHrid
 * @param {Map<string, number>} playerLevels
 * @param {Object} itemDetailMap
 * @param {Set<string>} relevantStats
 * @returns {Array<{ hrid: string, name: string, type: string }>}
 */
function getCandidatesForSlot(locationHrid, playerLevels, itemDetailMap, relevantStats) {
    const validEqTypes = new Set(LOCATION_TO_EQUIPMENT_TYPES[locationHrid] || []);
    if (!validEqTypes.size) return [];

    return Object.entries(itemDetailMap)
        .filter(([_hrid, detail]) => {
            if (!detail.equipmentDetail) return false;
            if (!validEqTypes.has(detail.equipmentDetail.type)) return false;
            if (!affectsSkill(detail, relevantStats)) return false;
            return meetsLevelRequirements(detail, playerLevels);
        })
        .map(([hrid, detail]) => ({ hrid, name: detail.name, type: detail.equipmentDetail.type }));
}

/**
 * Get all equippable items for a slot that have stats relevant to the given skill.
 * Availability is based on the player's skill levels, with the planned skill at its planned
 * level when one is given — the same levels the simulator scores at.
 * @param {string} locationHrid
 * @param {string} skillName
 * @param {number|null} [plannedLevel] - Level of `skillName` being planned; null uses the live level
 * @returns {Array<{ hrid, name, available, maxReq, itemLevel }>} Sorted by itemLevel descending
 */
export function getItemsForSlot(locationHrid, skillName, plannedLevel = null) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) return [];

    const validEqTypes = new Set(LOCATION_TO_EQUIPMENT_TYPES[locationHrid] || []);
    if (!validEqTypes.size) return [];

    const skills = dataManager.getSkills() || [];
    const playerLevels = Number.isFinite(plannedLevel)
        ? buildPlayerLevelMap(skillName, plannedLevel)
        : new Map(skills.map((s) => [s.skillHrid, s.level]));
    const relevantStats = getRelevantStatsForSkill(skillName);

    const result = [];
    for (const [hrid, detail] of Object.entries(gameData.itemDetailMap)) {
        if (!detail.equipmentDetail) continue;
        if (!validEqTypes.has(detail.equipmentDetail.type)) continue;
        const stats = detail.equipmentDetail.noncombatStats;
        if (!stats) continue;
        // Only include items with at least one relevant non-zero stat for this skill
        if (!Object.entries(stats).some(([field, val]) => val > 0 && relevantStats.has(field))) continue;

        let available = true;
        let maxReq = 1;
        for (const req of detail.equipmentDetail.levelRequirements || []) {
            if (!req.skillHrid) continue;
            if (req.level > maxReq) maxReq = req.level;
            if ((playerLevels.get(req.skillHrid) ?? 1) < req.level) available = false;
        }

        result.push({ hrid, name: detail.name, available, maxReq, itemLevel: detail.itemLevel || 0 });
    }

    return result.sort((a, b) => b.itemLevel - a.itemLevel || a.name.localeCompare(b.name));
}

const SKILLING_BUFF_TYPES = new Set([
    '/buff_types/efficiency',
    '/buff_types/wisdom',
    '/buff_types/gathering',
    '/buff_types/processing',
    '/buff_types/artisan',
    '/buff_types/gourmet',
    '/buff_types/action_level',
    '/buff_types/alchemy_success',
]);

/**
 * Get all consumable drink items that provide skilling-relevant buffs.
 * @returns {Array<{ hrid, name }>} Sorted by name
 */
export function getSkillDrinkItems() {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) return [];

    const result = [];
    for (const [hrid, detail] of Object.entries(gameData.itemDetailMap)) {
        if (!detail.consumableDetail?.buffs?.length) continue;
        const hasSkillBuff = detail.consumableDetail.buffs.some(
            (b) => SKILLING_BUFF_TYPES.has(b.typeHrid) || b.typeHrid?.endsWith('_level')
        );
        if (!hasSkillBuff) continue;
        result.push({ hrid, name: detail.name });
    }

    return result.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * List real item bases available to the Alchemy optimizer's manual item picker.
 * Action-specific validity remains the calculator's responsibility.
 * @returns {Array<{hrid: string, name: string}>}
 */
export function getAlchemyItemOptions() {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
    if (!itemDetailMap) return [];
    return Object.entries(itemDetailMap)
        .filter(([, detail]) => detail.alchemyDetail)
        .map(([hrid, detail]) => ({ hrid, name: detail.name }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

const POUCH_LOCATION = '/item_locations/pouch';

/**
 * The owned pouch that serves teas best: most drink slots, then the most Drink Concentration.
 * @param {Map<string, number>} enhancementLevels - Owned items, worn ones included
 * @returns {{itemHrid: string, enhancementLevel: number}|null} null when no owned pouch adds either
 */
function bestOwnedPouch(enhancementLevels) {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
    const playerLevels = new Map((dataManager.getSkills() || []).map((s) => [s.skillHrid, s.level]));
    let best = null;
    for (const [itemHrid, enhancementLevel] of enhancementLevels) {
        const detail = itemDetailMap[itemHrid];
        if (detail?.equipmentDetail?.type !== '/equipment_types/pouch') continue;
        if (!meetsLevelRequirements(detail, playerLevels)) continue;
        const slots = Number(detail.equipmentDetail.combatStats?.drinkSlots) || 0;
        const concentration = Number(detail.equipmentDetail.noncombatStats?.drinkConcentration) || 0;
        if (!(slots > 0) && !(concentration > 0)) continue;
        if (best && (slots < best.slots || (slots === best.slots && concentration <= best.concentration))) continue;
        best = { itemHrid, enhancementLevel, slots, concentration };
    }
    return best && { itemHrid: best.itemHrid, enhancementLevel: best.enhancementLevel };
}

/**
 * Build the equipment a player can actually apply from optimizer results. A recommended item is
 * usable only when it exists in inventory; other slots retain the selected comparison loadout.
 * Slots are ranked without teas, so no pouch is ever recommended: with no loadout to compare, the
 * best owned one is worn, or the tea search would have a single drink slot.
 * @param {Object} slots
 * @param {Map<string, number>} enhancementLevels
 * @param {Map<string, Object>|null} loadoutItemMap
 * @returns {Map<string, {itemHrid: string, enhancementLevel: number}>}
 */
export function buildAchievableEquipment(slots, enhancementLevels, loadoutItemMap = null) {
    const equipment = new Map(loadoutItemMap || []);
    for (const [locationHrid, slotData] of Object.entries(slots || {})) {
        const best = slotData.progression[slotData.progression.length - 1];
        if (!best?.itemHrid || !enhancementLevels.has(best.itemHrid)) continue;
        equipment.set(locationHrid, {
            itemHrid: best.itemHrid,
            enhancementLevel: enhancementLevels.get(best.itemHrid),
        });
    }
    if (!loadoutItemMap?.size && !equipment.has(POUCH_LOCATION)) {
        const pouch = bestOwnedPouch(enhancementLevels);
        if (pouch) equipment.set(POUCH_LOCATION, pouch);
    }
    return equipment;
}

/**
 * Gold cost of moving into a recommended item, netted against selling whatever currently
 * occupies the slot (the Combat Sim Upgrade Advisor's tier-upgrade convention: buy target -
 * sell current). With no current item the cost is the full buy price.
 *
 * Both legs resolve under the player's own pricing mode (`context: 'profit'`), so a comparison
 * never charges one side at the user's mode and credits the other at a different one. The sale is
 * credited net of the market tax, since the coins the sale pays are what cover the purchase.
 *
 * A current item that is not tradable (`isTradable === false`) has no sale value and is not
 * netted: it cannot be sold, so the full buy price stands.
 *
 * Returns null when either leg has no resolvable price: an unpriceable upgrade is reported as
 * unpriceable rather than costed at zero, matching the optimizer's existing treatment of
 * unpriced materials.
 *
 * @param {string} itemHrid - Item being recommended
 * @param {number} enhancementLevel - Enhancement level the recommendation is scored at
 * @param {{itemHrid: string, enhancementLevel: number}|null} currentEquipped - Item to net against
 * @returns {number|null} Net gold cost, or null when it cannot be priced
 */
export function calculateSlotUpgradeCost(itemHrid, enhancementLevel, currentEquipped = null) {
    if (!itemHrid) return null;

    let buyPrice = null;
    if (enhancementLevel > 0) {
        // Only a quote at the level itself prices an enhanced piece. resolveItemPrice's shop floor
        // ignores the level, so a shop-sold item with no +N listing would be quoted at its +0 shop
        // price as the +N piece and this fallback would never run.
        buyPrice = getItemPrice(itemHrid, { context: 'profit', side: 'buy', enhancementLevel });
        if (typeof buyPrice !== 'number') {
            buyPrice = null;
            const base = resolveItemPrice(itemHrid, { context: 'profit', side: 'buy', enhancementLevel: 0 });
            const gameData = dataManager.getInitClientData();
            const enhancementCost = calculateDirectEnhancementCost(itemHrid, 0, enhancementLevel, gameData);
            if (!base.missing && !base.partial && typeof base.price === 'number' && enhancementCost !== null) {
                buyPrice = base.price + enhancementCost;
            }
        }
    } else {
        const buy = resolveItemPrice(itemHrid, { context: 'profit', side: 'buy', enhancementLevel: 0 });
        if (!buy.missing && !buy.partial && typeof buy.price === 'number') buyPrice = buy.price;
    }
    if (typeof buyPrice !== 'number') return null;

    if (!currentEquipped?.itemHrid) return buyPrice;

    // An untradable current piece (refined gear, for one) can never be sold, so selling it recovers
    // nothing: the full buy price is the real cost. Not netted, and not "unpriced" either, which a
    // production-cost estimate or missing quote for it would otherwise cause. The game marks tradables
    // with `isTradable: true` and leaves the field off untradable gear (capes, quivers), so only an
    // explicit true is sellable; an item with no detail record at all keeps the old netting.
    const currentDetail = dataManager.getInitClientData()?.itemDetailMap?.[currentEquipped.itemHrid];
    if (currentDetail && currentDetail.isTradable !== true) return buyPrice;

    const sell = resolveItemPrice(currentEquipped.itemHrid, {
        context: 'profit',
        side: 'sell',
        enhancementLevel: currentEquipped.enhancementLevel || 0,
    });
    if (sell.missing || sell.partial || typeof sell.price !== 'number') return null;

    // Selling the worn piece pays the market tax, floored to whole coins per unit as the game pays it
    // (none for an Iron Cow), the way the Combat Sim Upgrade Advisor credits a resale
    const proceeds = Math.floor(sell.price * (1 - outputTaxRate()));
    return Math.max(0, buyPrice - proceeds);
}

/**
 * What a whole setup earns: {@link calculateSkillPerformance}, with the two things a plan needs on top. Teas beyond the
 * setup's drink slots are not drunk, and Alchemy's gold is held to what the market buys, as Best Items holds it.
 *
 * @param {string} skillName
 * @param {{equipment: Map<string, Object>, teas: Array<string|null>}} setup
 * @param {number} playerLevel
 * @param {Set<string>|null} selectedActionHrids
 * @param {Object} [options]
 * @param {Object|null} [options.alchemyContext] - The Alchemy item to price. Null prices none: no gold, and XP from a
 *   representative item
 * @param {boolean} [options.volumeCap] - Hold Alchemy gold to the measured market volume, selling and buying (what is already looked up)
 * @param {'xp'|'gold'|null} [options.only] - See {@link calculateSkillPerformance}
 * @param {Object|null} [options.sharedPrices] - See {@link calculateSkillPerformance}
 * @returns {Object} Its figures, plus `teasNotDrunk` (HRIDs), and for Alchemy `uncappedGoldPerHour`, `liquidityLimit`
 *   (null when volume does not bind) and `unmeasured` (sold items with no volume figure)
 */
export function evaluateSetup(
    skillName,
    { equipment, teas },
    playerLevel,
    selectedActionHrids = null,
    { alchemyContext = null, volumeCap = false, only = null, sharedPrices = null } = {}
) {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
    const chosen = (teas || []).filter(Boolean);
    const drunk = chosen.slice(0, getDrinkSlotCount(equipment, itemDetailMap));
    const isAlchemy = skillName.toLowerCase() === 'alchemy';
    const performance = calculateSkillPerformance(skillName, equipment, drunk, playerLevel, selectedActionHrids, {
        alchemyContext: isAlchemy ? alchemyContext : null,
        useRunningAlchemy: false,
        only,
        sharedPrices,
    });
    const result = { ...performance, teasNotDrunk: chosen.slice(drunk.length) };
    if (!isAlchemy) return result;
    // The representative item stands in for XP only: its gold answers a question nobody asked
    if (!alchemyContext) return { ...result, goldPerHour: 0, signedGoldPerHour: null, hasMissingPrices: false };

    result.uncappedGoldPerHour = result.goldPerHour;
    result.liquidityLimit = null;
    result.unmeasured = [];
    if (volumeCap && result.goldPerHour > 0) {
        const capped = capProfitRateCached({
            goldPerHour: result.goldPerHour,
            sells: sellsFromProfitData(result.alchemyProfitData),
            buys: buysFromProfitData(result.alchemyProfitData),
        });
        result.goldPerHour = capped.goldPerHour;
        result.liquidityLimit = capped.capped ? capped.limit : null;
        result.unmeasured = capped.unmeasured || [];
    }
    return result;
}

const MAIN_HAND = '/item_locations/main_hand';
const OFF_HAND = '/item_locations/off_hand';

/**
 * A setup's gear with one slot changed. A two-handed weapon takes the off hand with it, and an off-hand item takes off
 * a two-handed weapon. The setup's talisman bonuses come along: a plain Map copy drops them.
 * @param {Map<string, Object>} equipment
 * @param {string} locationHrid
 * @param {{itemHrid: string, enhancementLevel: number}} item
 * @param {Object} itemDetailMap
 * @returns {Map<string, Object>}
 */
function withSlot(equipment, locationHrid, item, itemDetailMap) {
    const isTwoHand = (itemHrid) => itemDetailMap[itemHrid]?.equipmentDetail?.type === '/equipment_types/two_hand';
    const swapped = attachTalismanBonuses(new Map(equipment), talismanBonusesOf(equipment));
    swapped.set(locationHrid, item);
    if (locationHrid === MAIN_HAND && isTwoHand(item.itemHrid)) swapped.delete(OFF_HAND);
    if (locationHrid === OFF_HAND && isTwoHand(swapped.get(MAIN_HAND)?.itemHrid)) swapped.delete(MAIN_HAND);
    return swapped;
}

/**
 * The XP and gold of the starting point and of any one-slot change to it. With a setup, that setup with the slot
 * swapped. Without one, the item alone on an otherwise empty character with no teas.
 * Each figure is worked out once per run; the memo is this object's, so it cannot outlive the run's prices and gear.
 * @returns {{baseline: function(string): number, swap: function(string, string, number, string): number,
 *   performance: Object|null}}
 */
function makeScorer({ skillName, playerLevel, selectedActionHrids, alchemyContext, setup, volumeCap, itemDetailMap }) {
    const isAlchemy = skillName.toLowerCase() === 'alchemy';
    const memo = new Map();
    const remember = (key, make) => {
        if (!memo.has(key)) memo.set(key, make());
        return memo.get(key);
    };

    if (!setup && !isAlchemy) {
        const score = (goal, equipment) =>
            scoreEquipmentSetup(skillName, goal, equipment, playerLevel, selectedActionHrids, [], null);
        return {
            performance: null,
            baseline: (goal) => remember(goal, () => score(goal, new Map())),
            swap: (goal, locationHrid, itemHrid, enhancementLevel) =>
                remember(`${goal}|${locationHrid}|${itemHrid}|${enhancementLevel}`, () =>
                    score(goal, new Map([[locationHrid, { itemHrid, enhancementLevel }]]))
                ),
        };
    }

    const start = setup || { equipment: new Map(), teas: [] };
    const sharedPrices = {};
    const evaluate = (equipment, only) =>
        evaluateSetup(skillName, { equipment, teas: start.teas }, playerLevel, selectedActionHrids, {
            alchemyContext,
            volumeCap,
            sharedPrices,
            only,
        });
    const performance = evaluate(start.equipment, null);
    const read = (figures, goal) => (goal === 'xp' ? figures.xpPerHour : figures.goldPerHour) || 0;
    return {
        performance,
        baseline: (goal) => read(performance, goal),
        swap: (goal, locationHrid, itemHrid, enhancementLevel) => {
            // Alchemy works out both figures together; the others only the one asked for
            const only = isAlchemy ? null : goal;
            const figures = remember(`${only}|${locationHrid}|${itemHrid}|${enhancementLevel}`, () =>
                evaluate(withSlot(start.equipment, locationHrid, { itemHrid, enhancementLevel }, itemDetailMap), only)
            );
            return read(figures, goal);
        },
    };
}

/**
 * Whether a score beats another by more than rounding: the same rate reached by another sum is not an upgrade.
 * @param {number} score
 * @param {number} than
 * @returns {boolean}
 */
function beats(score, than) {
    return score > than + Math.abs(than) * 1e-9;
}

/**
 * Optimize a skill for the given player level and selected actions: for each slot, the best item at each breakpoint.
 *
 * With a `setup`, each candidate is scored inside it (its other gear, its teas, its talismans), against the setup as it
 * stands, so a row's gain is what that one change is worth. Without one, each is scored alone on an empty character.
 *
 * @param {string} skillName
 * @param {number} playerLevel
 * @param {Set<string>|null} selectedActionHrids - HRIDs of actions to score against, or null for all
 * @param {Object|null} alchemyItemOverride - The Alchemy item to price
 * @param {Object} [options]
 * @param {'xp'|'gold'|null} [options.goal] - What ranks the slots; null is gold for gathering, XP for production
 * @param {string|null} [options.alchemySource] - Where the item came from ('selected', 'running', 'best'), or null when
 *   the caller found none. Left out, no item given means the running action's
 * @param {{equipment: Map<string, Object>, teas: Array<string|null>}|null} [options.setup]
 * @param {Map<string, number>|null} [options.ownedLevels] - Owned items, for `achievableEquipment`
 * @param {boolean} [options.volumeCap] - See {@link evaluateSetup}
 * @returns {Object|null}
 */
export function optimizeSkill(
    skillName,
    playerLevel,
    selectedActionHrids = null,
    alchemyItemOverride = null,
    { goal: goalChoice = null, alchemySource, setup = null, ownedLevels = null, volumeCap = false } = {}
) {
    // Gathering skills: score for Gold — captures gathering quantity, rare/essence find + speed/efficiency.
    // Production skills: score for XP — more reliable since it doesn't depend on market prices.
    const goal = goalChoice || (GATHERING_SKILLS.has(skillName.toLowerCase()) ? 'gold' : 'xp');
    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) return null;

    const { itemDetailMap } = gameData;
    const isAlchemy = skillName.toLowerCase() === 'alchemy';
    const playerLevels = buildPlayerLevelMap(skillName, playerLevel);
    let alchemyContext = null;
    let source = null;
    if (isAlchemy) {
        const running = !alchemyItemOverride && alchemySource === undefined ? resolveActiveAlchemyItemContext() : null;
        alchemyContext = alchemyItemOverride || running;
        source = alchemySource ?? (alchemyItemOverride ? 'selected' : running ? 'running' : null);
    }
    if (
        alchemyContext &&
        (!isAlchemyContextApplicable(alchemyContext, itemDetailMap) ||
            (selectedActionHrids && !selectedActionHrids.has(`/actions/alchemy/${alchemyContext.actionType}`)))
    ) {
        return null;
    }

    const scorer = makeScorer({
        skillName,
        playerLevel,
        selectedActionHrids,
        alchemyContext,
        setup,
        volumeCap,
        itemDetailMap,
    });
    const xpBaseline = scorer.baseline('xp');
    const goldBaseline = scorer.baseline('gold');
    const baseline = goal === 'xp' ? xpBaseline : goldBaseline;
    const relevantStats = getRelevantStatsForSkill(skillName);

    const slots = {};
    let achievableEquipment = setup
        ? attachTalismanBonuses(new Map(setup.equipment), talismanBonusesOf(setup.equipment))
        : null;

    for (const locationHrid of SKILLING_LOCATIONS) {
        const candidates = getCandidatesForSlot(locationHrid, playerLevels, itemDetailMap, relevantStats);
        const worn = setup?.equipment.get(locationHrid) ?? null;
        if (!candidates.length) continue;

        // Collect union of all breakpoints across candidates (refined items differ)
        const allBreakpoints = new Set();
        for (const candidate of candidates) {
            for (const bp of getBreakpoints(locationHrid, candidate.hrid)) {
                allBreakpoints.add(bp);
            }
        }
        const sortedBreakpoints = [...allBreakpoints].sort((a, b) => a - b);

        const progression = [];
        let lastWinnerHrid = null;

        for (const bp of sortedBreakpoints) {
            let bestItem = null;
            let bestScore = baseline;
            let bestEffectiveLevel = bp;

            for (const candidate of candidates) {
                // Refined items are never worth enhancing below +10, so they are
                // scored at +10 even in lower buckets — bestEffectiveLevel keeps
                // what was actually scored, since it can differ from the bucket
                const effectiveLevel = candidate.hrid.includes('_refined') ? Math.max(bp, 10) : bp;
                const score = scorer.swap(goal, locationHrid, candidate.hrid, effectiveLevel);

                if (beats(score, bestScore)) {
                    bestScore = score;
                    bestItem = candidate;
                    bestEffectiveLevel = effectiveLevel;
                }
            }

            const scoreOf = (wanted) => {
                if (!bestItem) return wanted === 'xp' ? xpBaseline : goldBaseline;
                if (goal === wanted) return bestScore;
                return scorer.swap(wanted, locationHrid, bestItem.hrid, bestEffectiveLevel);
            };
            progression.push({
                breakpoint: bp,
                enhancementLevel: bestItem ? bestEffectiveLevel : bp,
                itemHrid: bestItem?.hrid ?? null,
                itemName: bestItem?.name ?? null,
                score: bestScore,
                xpScore: scoreOf('xp'),
                goldScore: scoreOf('gold'),
                isChange: (bestItem?.hrid ?? null) !== lastWinnerHrid,
            });

            lastWinnerHrid = bestItem?.hrid ?? null;
        }

        if (setup && ownedLevels) {
            let best = null;
            for (const { hrid: itemHrid } of candidates) {
                if (!ownedLevels.has(itemHrid)) continue;
                const enhancementLevel = ownedLevels.get(itemHrid);
                const score = scorer.swap(goal, locationHrid, itemHrid, enhancementLevel);
                if (beats(score, best?.score ?? baseline)) best = { itemHrid, enhancementLevel, score };
            }
            if (best) {
                const { itemHrid, enhancementLevel } = best;
                achievableEquipment = withSlot(
                    achievableEquipment,
                    locationHrid,
                    { itemHrid, enhancementLevel },
                    itemDetailMap
                );
            }
        }

        // A slot where nothing beats the baseline is left out, unless the setup already wears something useful there:
        // that one is as good as it gets, which is an answer
        const wornCounts = Boolean(worn) && affectsSkill(itemDetailMap[worn.itemHrid], relevantStats);
        if (!wornCounts && !progression.some((p) => p.itemHrid !== null)) continue;

        slots[locationHrid] = {
            name: SLOT_DISPLAY_NAMES[locationHrid] || locationHrid,
            candidateCount: candidates.length,
            progression,
        };
    }

    // Every row's gold gain, its Payback and the gold sorts are scored by the tile calculators,
    // which treat an unpriced material as worth 0 rather than excluding the action. That holds on
    // every skill, whatever goal ranks the slots, so the check does too. An unpriced input is the
    // case that understates a cost, and is told apart for the wording. Alchemy's actions list no
    // materials: what its item consumes and yields is checked by the calculation itself.
    const goldHasMissingPrices = isAlchemy
        ? Boolean(scorer.performance?.hasMissingPrices)
        : skillGoldHasUnpricedMaterials(skillName, playerLevel, selectedActionHrids);
    const goldHasUnpricedInputs =
        !isAlchemy &&
        goldHasMissingPrices &&
        skillGoldHasUnpricedMaterials(skillName, playerLevel, selectedActionHrids, { inputsOnly: true });

    return {
        skill: skillName,
        playerLevel,
        goal,
        xpBaseline,
        goldBaseline,
        slots,
        goldHasMissingPrices,
        goldHasUnpricedInputs,
        alchemyContext,
        alchemySource: source,
        selectedActionHrids,
        setup,
        // The starting point's own figures; null when each item was scored alone
        performance: scorer.performance,
        // The setup with each slot's best owned improvement; null without a setup
        achievableEquipment,
    };
}
