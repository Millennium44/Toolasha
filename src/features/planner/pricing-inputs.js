/**
 * What a pricing is made from, as one string to compare.
 *
 * Pricing every method hands the page a frame many times over, and the world moves in between: an order book opens,
 * a setting is changed, a tool is swapped. Half a ranking at the old prices and half at the new is a figure for
 * neither, so the planner takes this before a pricing and again after it, and prices again when they differ.
 *
 * Settings are taken whole rather than by name. Which of them reach a price is spread over a dozen calculators, and
 * one that does not costs a repeated half second, where one left off the list costs a wrong plan.
 *
 * What is in the bag is left out on purpose: it moves with every action, each pass reads it once, and the drinks
 * running out are seen through the active drinks.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { expectedValueCalculator } from '../../utils/bundle-bridge.js';
import { getMarketValuesEpoch, refreshMarketValues } from '../../utils/market-values.js';
import { GATHERING_TYPES, PRODUCTION_TYPES } from '../../utils/profit-constants.js';
import { talismanBonusesOf } from '../../utils/talisman-bonuses.js';

const PRICED_TYPES = [...GATHERING_TYPES, ...PRODUCTION_TYPES, '/action_types/alchemy', '/action_types/enhancing'];

/** Buffs the calculators read off the character for each action type, which move without the buff state version */
const BUFF_MAPS = [
    'personalActionTypeBuffsMap',
    'communityActionTypeBuffsMap',
    'houseActionTypeBuffsMap',
    'achievementActionTypeBuffsMap',
    'mooPassActionTypeBuffsMap',
    'guildActionTypeBuffsMap',
];

/** What would be worn and drunk for each skill, a saved loadout's included */
function gearByType() {
    return PRICED_TYPES.map((type) => {
        const { equipment, drinks } = resolveActionContext(type) || {};
        const worn = [...(equipment?.entries?.() || [])]
            .map(([slot, item]) => `${slot}=${item?.itemHrid || ''}+${item?.enhancementLevel || 0}`)
            .sort();
        return [worn, (drinks || []).map((slot) => slot?.itemHrid || ''), talismanBonusesOf(equipment)];
    });
}

/**
 * Everything a price, a rate or a cost depends on, as it stands now.
 * @returns {string} Compared for equality only
 */
export function pricingInputs() {
    // The value map is read lazily; read here, its first load is not mistaken for a change
    refreshMarketValues();
    const characterData = dataManager.characterData;
    // Chest and token values are worked out again a moment after the prices they rest on move
    const chests = expectedValueCalculator();
    return JSON.stringify([
        marketAPI.lastFetchTimestamp || 0,
        marketAPI.priceVersion || 0,
        getMarketValuesEpoch(),
        [chests?.generation, chests?.completions],
        config.settingsMap,
        (dataManager.getSkills() || []).map((skill) => `${skill.skillHrid}:${skill.level}`),
        dataManager.getBuffStateVersion?.() ?? 0,
        gearByType(),
        [...(dataManager.getHouseRooms?.()?.values() || [])].map((room) => `${room?.houseRoomHrid}:${room?.level}`),
        (characterData?.communityBuffs || []).map((buff) => `${buff?.hrid}:${buff?.level}`),
        dataManager.personalActionTypeBuffsMap,
        BUFF_MAPS.map((name) => characterData?.[name]),
    ]);
}
