/**
 * Milkonomy Export Module
 * Constructs player data in Milkonomy format for external tools
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { getEnhancementMultiplier } from '../../utils/enhancement-multipliers.js';
import { SCROLL_BUFF_ITEMS } from '../../utils/scroll-buff-values.js';

/**
 * Get character data from dataManager (in-memory, always current).
 * @returns {Object|null}
 */
function getCharacterData() {
    const data = dataManager.characterData;
    if (!data) console.error('[Milkonomy Export] No character data found');
    return data || null;
}

/**
 * Get profile list from IndexedDB (cross-session, works on all platforms).
 * @returns {Promise<Array>}
 */
async function getProfileList() {
    try {
        return (await storage.getJSON('profile_list', 'combatExport', null)) || [];
    } catch (error) {
        console.error('[Milkonomy Export] Failed to get profile list:', error);
        return [];
    }
}

/**
 * Map equipment slot types to Milkonomy format
 * @param {string} slotType - Game slot type
 * @returns {string} Milkonomy slot name
 */
function mapSlotType(slotType) {
    const mapping = {
        '/equipment_types/milking_tool': 'milking_tool',
        '/equipment_types/foraging_tool': 'foraging_tool',
        '/equipment_types/woodcutting_tool': 'woodcutting_tool',
        '/equipment_types/cheesesmithing_tool': 'cheesesmithing_tool',
        '/equipment_types/crafting_tool': 'crafting_tool',
        '/equipment_types/tailoring_tool': 'tailoring_tool',
        '/equipment_types/cooking_tool': 'cooking_tool',
        '/equipment_types/brewing_tool': 'brewing_tool',
        '/equipment_types/alchemy_tool': 'alchemy_tool',
        '/equipment_types/enhancing_tool': 'enhancing_tool',
        '/equipment_types/legs': 'legs',
        '/equipment_types/body': 'body',
        '/equipment_types/back': 'back',
        '/equipment_types/charm': 'charm',
        '/equipment_types/off_hand': 'off_hand',
        '/equipment_types/head': 'head',
        '/equipment_types/hands': 'hands',
        '/equipment_types/feet': 'feet',
        '/equipment_types/neck': 'neck',
        '/equipment_types/earrings': 'earrings',
        '/equipment_types/ring': 'ring',
        '/equipment_types/pouch': 'pouch',
    };
    return mapping[slotType] || slotType;
}

/**
 * Get skill level by action type
 * @param {Array} skills - Character skills array
 * @param {string} actionType - Action type HRID (e.g., '/action_types/milking')
 * @returns {number} Skill level
 */
function getSkillLevel(skills, actionType) {
    const skillHrid = actionType.replace('/action_types/', '/skills/');
    const skill = skills.find((s) => s.skillHrid === skillHrid);
    if (!skill) {
        console.error(`[MilkonomyExport] Skill not found: ${skillHrid}`);
    }
    return skill?.level || 1;
}

/**
 * Map item location HRID to equipment slot type HRID
 * @param {string} locationHrid - Item location HRID (e.g., '/item_locations/brewing_tool')
 * @returns {string|null} Equipment slot type HRID or null
 */
function locationToSlotType(locationHrid) {
    // Map item locations to equipment slot types
    // Location format: /item_locations/X
    // Slot type format: /equipment_types/X
    if (!locationHrid || !locationHrid.startsWith('/item_locations/')) {
        return null;
    }

    const slotName = locationHrid.replace('/item_locations/', '');
    return `/equipment_types/${slotName}`;
}

/**
 * Check if an item has stats for a specific skill
 * @param {Object} itemDetail - Item detail from game data
 * @param {string} skillName - Skill name (e.g., 'brewing', 'enhancing')
 * @returns {boolean} True if item has stats for this skill
 */
function itemHasSkillStats(itemDetail, skillName) {
    if (!itemDetail || !itemDetail.equipmentDetail || !itemDetail.equipmentDetail.noncombatStats) {
        return false;
    }

    const stats = itemDetail.equipmentDetail.noncombatStats;

    // Check if any stat key contains the skill name (e.g., brewingSpeed, brewingEfficiency, brewingRareFind)
    for (const statKey of Object.keys(stats)) {
        if (statKey.toLowerCase().startsWith(skillName.toLowerCase())) {
            return true;
        }
    }

    return false;
}

/**
 * What an item gives a skill at its enhancement level: the sum of its stats named for that skill.
 * Ranks items of one slot against each other; it is not a rate.
 * @param {Object} itemDetail - Item detail from game data
 * @param {string} skillName - Skill name (e.g., 'brewing', 'enhancing')
 * @param {number} enhancementLevel - The copy's enhancement level
 * @returns {number} Summed stats
 */
function skillStatTotal(itemDetail, skillName, enhancementLevel) {
    let total = 0;
    for (const [statKey, value] of Object.entries(itemDetail.equipmentDetail.noncombatStats)) {
        if (statKey.toLowerCase().startsWith(skillName.toLowerCase())) total += Number(value) || 0;
    }
    return total * getEnhancementMultiplier(itemDetail, enhancementLevel);
}

/**
 * Get best equipment for a specific skill and slot from entire inventory
 * @param {Array} inventory - Full inventory array from dataManager
 * @param {Object} gameData - Game data (initClientData)
 * @param {string} skillName - Skill name (e.g., 'brewing', 'enhancing')
 * @param {string} slotType - Equipment slot type (e.g., '/equipment_types/brewing_tool')
 * @returns {Object} Equipment object or empty object with just type
 */
function getBestEquipmentForSkill(inventory, gameData, skillName, slotType) {
    if (!inventory || !gameData || !gameData.itemDetailMap) {
        return { type: mapSlotType(slotType) };
    }

    // Filter inventory for matching items
    const matchingItems = [];

    for (const invItem of inventory) {
        // Skip items without HRID
        if (!invItem.itemHrid) {
            continue;
        }

        const itemDetail = gameData.itemDetailMap[invItem.itemHrid];

        // Skip non-equipment items (resources, consumables, etc.)
        if (!itemDetail || !itemDetail.equipmentDetail) {
            continue;
        }

        // Check if item matches the slot type
        const itemSlotType = itemDetail.equipmentDetail.type;
        if (itemSlotType !== slotType) {
            continue;
        }

        // Check if item has stats for this skill
        if (!itemHasSkillStats(itemDetail, skillName)) {
            continue;
        }

        // Item matches! Add to candidates
        matchingItems.push({
            hrid: invItem.itemHrid,
            enhancementLevel: invItem.enhancementLevel || 0,
            name: itemDetail.name,
            score: skillStatTotal(itemDetail, skillName, invItem.enhancementLevel || 0),
        });
    }

    // Best by what the copy gives the skill: a low tier at a high level can be worse than a high tier at +0
    if (matchingItems.length > 0) {
        matchingItems.sort((a, b) => b.score - a.score || b.enhancementLevel - a.enhancementLevel);
        const best = matchingItems[0];

        const equipment = {
            type: mapSlotType(slotType),
            hrid: best.hrid,
        };

        // Only include enhanceLevel if the item can be enhanced (has the field)
        if (typeof best.enhancementLevel === 'number') {
            equipment.enhanceLevel = best.enhancementLevel > 0 ? best.enhancementLevel : null;
        }

        return equipment;
    }

    // No matching equipment found
    return { type: mapSlotType(slotType) };
}

/**
 * Get house room level for action type
 * @param {string} actionType - Action type HRID
 * @returns {number} House room level
 */
function getHouseLevel(actionType) {
    const roomMapping = {
        '/action_types/milking': '/house_rooms/dairy_barn',
        '/action_types/foraging': '/house_rooms/garden',
        '/action_types/woodcutting': '/house_rooms/log_shed',
        '/action_types/cheesesmithing': '/house_rooms/forge',
        '/action_types/crafting': '/house_rooms/workshop',
        '/action_types/tailoring': '/house_rooms/sewing_parlor',
        '/action_types/cooking': '/house_rooms/kitchen',
        '/action_types/brewing': '/house_rooms/brewery',
        '/action_types/alchemy': '/house_rooms/laboratory',
        '/action_types/enhancing': '/house_rooms/observatory',
    };

    const roomHrid = roomMapping[actionType];
    if (!roomHrid) return 0;

    return dataManager.getHouseRoomLevel(roomHrid) || 0;
}

/**
 * Get active teas for action type
 * @param {string} actionType - Action type HRID
 * @returns {Array} Array of tea item HRIDs
 */
function getActiveTeas(actionType) {
    const drinkSlots = dataManager.getActionDrinkSlots(actionType);
    if (!drinkSlots || drinkSlots.length === 0) return [];

    return drinkSlots.filter((slot) => slot && slot.itemHrid).map((slot) => slot.itemHrid);
}

/**
 * Whether an item has any noncombat (skilling) stats
 * @param {Object} [itemDetail] - Item detail from game data
 * @returns {boolean} False for combat-only gear and for an item the game data does not know
 */
function hasSkillingStats(itemDetail) {
    return Object.keys(itemDetail?.equipmentDetail?.noncombatStats || {}).length > 0;
}

/**
 * Get equipment from profile's wearableItemMap for a specific slot type
 * @param {Object} wearableItemMap - Profile's equipped items
 * @param {Object} gameData - Game data
 * @param {string} slotType - Equipment slot type (e.g., '/equipment_types/milking_tool')
 * @param {string|null} skillName - If provided, only include item if it has stats for this skill
 * @returns {Object} Equipment object or empty object with just type
 */
function getProfileEquipment(wearableItemMap, gameData, slotType, skillName = null) {
    if (!wearableItemMap) return { type: mapSlotType(slotType) };

    // wearableItemMap keys are item location HRIDs (e.g., '/item_locations/milking_tool')
    for (const [locationHrid, item] of Object.entries(wearableItemMap)) {
        const itemSlotType = locationToSlotType(locationHrid);

        if (itemSlotType === slotType) {
            // If skillName is provided, only include the item if it has stats for that skill
            if (skillName) {
                const itemDetail = gameData?.itemDetailMap?.[item.itemHrid];
                if (!itemHasSkillStats(itemDetail, skillName)) {
                    return { type: mapSlotType(slotType) };
                }
            }

            const equipment = {
                type: mapSlotType(slotType),
                hrid: item.itemHrid,
            };

            equipment.enhanceLevel = item.enhancementLevel > 0 ? item.enhancementLevel : null;

            return equipment;
        }
    }

    return { type: mapSlotType(slotType) };
}

/**
 * Get house level from profile's characterHouseRoomMap
 * @param {Object} houseRoomMap - Profile's house room map
 * @param {string} actionType - Action type HRID
 * @returns {number} House room level or 0
 */
function getProfileHouseLevel(houseRoomMap, actionType) {
    const roomMapping = {
        '/action_types/milking': '/house_rooms/dairy_barn',
        '/action_types/foraging': '/house_rooms/garden',
        '/action_types/woodcutting': '/house_rooms/log_shed',
        '/action_types/cheesesmithing': '/house_rooms/forge',
        '/action_types/crafting': '/house_rooms/workshop',
        '/action_types/tailoring': '/house_rooms/sewing_parlor',
        '/action_types/cooking': '/house_rooms/kitchen',
        '/action_types/brewing': '/house_rooms/brewery',
        '/action_types/alchemy': '/house_rooms/laboratory',
        '/action_types/enhancing': '/house_rooms/observatory',
    };

    const roomHrid = roomMapping[actionType];
    if (!roomHrid || !houseRoomMap) return 0;

    const room = houseRoomMap[roomHrid];
    return room?.level || 0;
}

/**
 * Construct action config from profile data (for external profiles)
 * @param {string} skillName - Skill name (e.g., 'milking')
 * @param {Array} skills - Character skills array from profile
 * @param {Object} wearableItemMap - Profile's equipped items
 * @param {Object} houseRoomMap - Profile's house room map
 * @param {Object} gameData - Game data
 * @returns {Object} Action config object
 */
function constructActionConfigFromProfile(skillName, skills, wearableItemMap, houseRoomMap, gameData) {
    const actionType = `/action_types/${skillName}`;
    const toolType = `/equipment_types/${skillName}_tool`;
    const legsType = '/equipment_types/legs';
    const bodyType = '/equipment_types/body';
    const backType = '/equipment_types/back';
    const charmType = '/equipment_types/charm';

    return {
        action: skillName,
        playerLevel: getSkillLevel(skills, actionType),
        tool: getProfileEquipment(wearableItemMap, gameData, toolType),
        legs: getProfileEquipment(wearableItemMap, gameData, legsType, skillName),
        body: getProfileEquipment(wearableItemMap, gameData, bodyType, skillName),
        back: getProfileEquipment(wearableItemMap, gameData, backType, skillName),
        charm: getProfileEquipment(wearableItemMap, gameData, charmType, skillName),
        houseLevel: getProfileHouseLevel(houseRoomMap, actionType),
        tea: [], // Not available from profile
    };
}

/**
 * Construct action config for a skill
 * @param {string} skillName - Skill name (e.g., 'milking')
 * @param {Object} skills - Character skills array
 * @param {Array} inventory - Full inventory array
 * @param {Object} gameData - Game data (initClientData)
 * @returns {Object} Action config object
 */
function constructActionConfig(skillName, skills, inventory, gameData) {
    const actionType = `/action_types/${skillName}`;
    const toolType = `/equipment_types/${skillName}_tool`;
    const legsType = '/equipment_types/legs';
    const bodyType = '/equipment_types/body';
    const backType = '/equipment_types/back';
    const charmType = '/equipment_types/charm';

    return {
        action: skillName,
        playerLevel: getSkillLevel(skills, actionType),
        tool: getBestEquipmentForSkill(inventory, gameData, skillName, toolType),
        legs: getBestEquipmentForSkill(inventory, gameData, skillName, legsType),
        body: getBestEquipmentForSkill(inventory, gameData, skillName, bodyType),
        back: getBestEquipmentForSkill(inventory, gameData, skillName, backType),
        charm: getBestEquipmentForSkill(inventory, gameData, skillName, charmType),
        houseLevel: getHouseLevel(actionType),
        tea: getActiveTeas(actionType),
    };
}

/**
 * Get equipment from currently equipped items (for special slots)
 * Only includes items that have noncombat (skilling) stats
 * @param {Map} equipmentMap - Currently equipped items map
 * @param {Object} gameData - Game data (initClientData)
 * @param {string} slotType - Equipment slot type (e.g., '/equipment_types/off_hand')
 * @returns {Object} Equipment object or empty object with just type
 */
function getEquippedItem(equipmentMap, gameData, slotType) {
    for (const [locationHrid, item] of equipmentMap) {
        // Derive the slot type from the location HRID
        const itemSlotType = locationToSlotType(locationHrid);

        if (itemSlotType === slotType) {
            // Check if item has any noncombat (skilling) stats
            const itemDetail = gameData.itemDetailMap[item.itemHrid];
            if (!hasSkillingStats(itemDetail)) {
                // Item we can't look up, or one with no skilling stats (combat-only like Cheese Buckler) - skip it
                continue;
            }

            // Item has skilling stats - include it
            const equipment = {
                type: mapSlotType(slotType),
                hrid: item.itemHrid,
            };

            // Only include enhanceLevel if the item has an enhancement level field
            if (typeof item.enhancementLevel === 'number') {
                equipment.enhanceLevel = item.enhancementLevel > 0 ? item.enhancementLevel : null;
            }

            return equipment;
        }
    }

    // No equipment in this slot (or only combat-only items)
    return { type: mapSlotType(slotType) };
}

/**
 * Get active seal item HRIDs from personal buffs.
 * @returns {Array<string>} Array of seal item HRIDs (e.g., '/items/seal_of_gathering')
 */
function getActiveSeals() {
    const personalBuffMap = dataManager.personalActionTypeBuffsMap || {};
    const activeBuffTypes = new Set();

    for (const buffArray of Object.values(personalBuffMap)) {
        if (!Array.isArray(buffArray)) continue;
        for (const buff of buffArray) {
            if (buff?.typeHrid && SCROLL_BUFF_ITEMS[buff.typeHrid]) {
                activeBuffTypes.add(buff.typeHrid);
            }
        }
    }

    return Array.from(activeBuffTypes).map((buffType) => `/items/${SCROLL_BUFF_ITEMS[buffType]}`);
}

/**
 * Build achievement buff map for milkonomy export.
 * Checks if all achievements in each tier are completed.
 * @param {Object} characterData - Character data from init_character_data
 * @param {Object} gameData - Game data (initClientData)
 * @returns {Object} Achievement buff map with enabled flags per tier
 */
function getAchievementBuffMap(characterData, gameData) {
    const tiers = ['beginner', 'novice', 'adept', 'veteran', 'elite', 'champion'];
    const achievementBuffMap = {};

    for (const tier of tiers) {
        achievementBuffMap[tier] = { type: tier, enabled: false };
    }

    const achievements = characterData?.characterAchievements;
    const detailMap = gameData?.achievementDetailMap;
    if (!achievements || !detailMap) return achievementBuffMap;

    // Count completed and total per tier
    const tierCompleted = {};
    const tierTotal = {};

    for (const achData of Object.values(detailMap)) {
        if (!achData.tierHrid) continue;
        const tierName = achData.tierHrid.replace('/achievement_tiers/', '');
        tierTotal[tierName] = (tierTotal[tierName] || 0) + 1;
    }

    for (const achievement of achievements) {
        if (!achievement.isCompleted || !achievement.achievementHrid) continue;
        const achDetails = detailMap[achievement.achievementHrid];
        if (!achDetails?.tierHrid) continue;
        const tierName = achDetails.tierHrid.replace('/achievement_tiers/', '');
        tierCompleted[tierName] = (tierCompleted[tierName] || 0) + 1;
    }

    for (const tier of tiers) {
        const completed = tierCompleted[tier] || 0;
        const total = tierTotal[tier] || 0;
        achievementBuffMap[tier].enabled = completed > 0 && completed === total;
    }

    return achievementBuffMap;
}

/**
 * Construct Milkonomy export object
 * @param {string|null} externalProfileId - Optional profile ID (for viewing other players' profiles)
 * @returns {Object|null} Milkonomy export data or null
 */
export async function constructMilkonomyExport(externalProfileId = null) {
    try {
        const characterData = getCharacterData();
        if (!characterData) {
            console.error('[Milkonomy Export] No character data available');
            return null;
        }

        const gameData = dataManager.getInitClientData();
        if (!gameData) {
            console.error('[Milkonomy Export] No game data available');
            return null;
        }

        const skillNames = [
            'milking',
            'foraging',
            'woodcutting',
            'cheesesmithing',
            'crafting',
            'tailoring',
            'cooking',
            'brewing',
            'alchemy',
            'enhancing',
        ];

        const specialSlots = [
            '/equipment_types/off_hand',
            '/equipment_types/head',
            '/equipment_types/hands',
            '/equipment_types/feet',
            '/equipment_types/neck',
            '/equipment_types/earrings',
            '/equipment_types/ring',
            '/equipment_types/pouch',
        ];

        // Check if exporting another player's profile
        if (externalProfileId && externalProfileId !== characterData.character?.id) {
            const profileList = await getProfileList();
            const profile = profileList.find((p) => p.characterID === externalProfileId);

            if (!profile) {
                console.error('[Milkonomy Export] Profile not found for:', externalProfileId);
                return null;
            }

            // Build export from profile data
            const profileSkills = profile.profile?.characterSkills || [];
            const wearableItemMap = profile.profile?.wearableItemMap || {};
            const houseRoomMap = profile.profile?.characterHouseRoomMap || {};
            const name = profile.characterName || 'Player';
            const color = '#90ee90';

            // Build action config map from profile
            const actionConfigMap = {};
            for (const skillName of skillNames) {
                actionConfigMap[skillName] = constructActionConfigFromProfile(
                    skillName,
                    profileSkills,
                    wearableItemMap,
                    houseRoomMap,
                    gameData
                );
            }

            // Build special equipment map from profile
            const specialEquipmentMap = {};
            for (const slotType of specialSlots) {
                const slotName = mapSlotType(slotType);
                const equipment = getProfileEquipment(wearableItemMap, gameData, slotType);
                // Combat-only gear is left out, as it is from the player's own export
                const sent = hasSkillingStats(gameData.itemDetailMap?.[equipment.hrid]);
                specialEquipmentMap[slotName] = sent ? equipment : { type: slotName };
            }

            // Community buffs are global, use current values
            const communityBuffMap = {};
            const buffTypes = ['experience', 'gathering_quantity', 'production_efficiency', 'enhancing_speed'];
            for (const buffType of buffTypes) {
                const buffHrid = `/community_buff_types/${buffType}`;
                const level = dataManager.getCommunityBuffLevel(buffHrid) || 0;
                communityBuffMap[buffType] = {
                    type: buffType,
                    hrid: buffHrid,
                    level: level,
                };
            }

            return {
                name,
                color,
                // Profile does not expose the other player's active seal buffs — do not substitute our own
                seals: [],
                actionConfigMap,
                specialEquimentMap: specialEquipmentMap,
                communityBuffMap,
                achievementBuffMap: getAchievementBuffMap(
                    { characterAchievements: profile.profile?.characterAchievements },
                    gameData
                ),
            };
        }

        // Export own character data
        const skills = characterData.characterSkills || [];
        const inventory = dataManager.getInventory();
        const equipmentMap = dataManager.getEquipment();

        if (!inventory) {
            console.error('[Milkonomy Export] No inventory data available');
            return null;
        }

        // Character name and color
        const name = characterData.character?.name || 'Player';
        const color = '#90ee90'; // Default color (light green)

        // Build action config map for all 10 skills
        const actionConfigMap = {};
        for (const skillName of skillNames) {
            actionConfigMap[skillName] = constructActionConfig(skillName, skills, inventory, gameData);
        }

        // Build special equipment map (non-skill-specific equipment)
        const specialEquipmentMap = {};
        for (const slotType of specialSlots) {
            const slotName = mapSlotType(slotType);
            const equipment = getEquippedItem(equipmentMap, gameData, slotType);
            if (equipment.hrid) {
                specialEquipmentMap[slotName] = equipment;
            } else {
                specialEquipmentMap[slotName] = { type: slotName };
            }
        }

        // Build community buff map
        const communityBuffMap = {};
        const buffTypes = ['experience', 'gathering_quantity', 'production_efficiency', 'enhancing_speed'];

        for (const buffType of buffTypes) {
            const buffHrid = `/community_buff_types/${buffType}`;
            const level = dataManager.getCommunityBuffLevel(buffHrid) || 0;
            communityBuffMap[buffType] = {
                type: buffType,
                hrid: buffHrid,
                level: level,
            };
        }

        // Construct final export object
        return {
            name,
            color,
            seals: getActiveSeals(),
            actionConfigMap,
            specialEquimentMap: specialEquipmentMap,
            communityBuffMap,
            achievementBuffMap: getAchievementBuffMap(characterData, gameData),
        };
    } catch (error) {
        console.error('[Milkonomy Export] Export construction failed:', error);
        return null;
    }
}
