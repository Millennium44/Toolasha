/**
 * Utilities to parse the MWI character share modal into a urpt string
 * for https://tib-san.gitlab.io/mwi-character-sheet/. Food is not present in the modal, so it is
 * emitted as empty entries.
 *
 * Sections, joined by ';': general, skills, equipment (15 slots, belt last), abilities, consumables, housing,
 * achievements, talismans (3 slots).
 *
 * Usage:
 *   import { buildCharacterSheetLink } from './character-sheet.js';
 *   const url = buildCharacterSheetLink(); // assumes modal is open in DOM
 */

import { talismanIconHrid } from '../../utils/talisman-appearance.js';
import { BELT_LOCATION, COMBAT_TALISMAN_TYPE } from '../../utils/talisman-bonuses.js';

const TALISMAN_SLOTS = 3;
const TALISMAN_LINES = 4;
/** The viewer's grades are the wire's: 1 to 6 */
const TALISMAN_MAX_GRADE = 6;
// The viewer splits on ';', ',' and '.', so only a plain id may reach the link
const PLAIN_ID = /^[a-z0-9_]+$/;

/**
 * The talismans section: three comma-joined slots, each `icon.m1.g1.m2.g2.m3.g3.m4.g4`; an empty slot is an empty
 * entry. A record another player shared carries no icon, so it draws its type's default, as the game does.
 * @param {Array<Object>|null|undefined} talismans - Records of the carded character only, with 1-based `slotIndex`
 * @param {Object} clientData - Init client data, for the icon rules
 * @param {boolean} combatOnly - Leave out skilling talismans (their slot stays empty)
 * @returns {string}
 */
function formatTalismans(talismans, clientData, combatOnly) {
    const slots = new Array(TALISMAN_SLOTS).fill('');
    for (const talisman of Array.isArray(talismans) ? talismans : []) {
        const type = talisman?.talismanTypeHrid;
        if (typeof type !== 'string' || (combatOnly && type !== COMBAT_TALISMAN_TYPE)) continue;
        const index = talisman.slotIndex - 1;
        if (!Number.isInteger(index) || index < 0 || index >= TALISMAN_SLOTS || slots[index]) continue;

        const icon = String(talismanIconHrid(talisman, clientData) || '')
            .split('/')
            .pop();
        const lines = [];
        for (const modifier of Array.isArray(talisman.modifiers) ? talisman.modifiers : []) {
            const id = typeof modifier?.hrid === 'string' ? modifier.hrid.replace('/talisman_modifiers/', '') : '';
            const grade = modifier?.grade;
            if (!PLAIN_ID.test(id) || !Number.isInteger(grade) || grade < 1 || grade > TALISMAN_MAX_GRADE) continue;
            lines.push([id, grade]);
        }

        const fields = [PLAIN_ID.test(icon) ? icon : ''];
        for (let i = 0; i < TALISMAN_LINES; i++) fields.push(...(lines[i] || ['', '']));
        slots[index] = fields.join('.');
    }
    return slots.join(',');
}

/**
 * Extra learned auras used by this character's saved combat or all-skills loadouts.
 * Read the server loadout map, not the optional snapshot feature's storage/cache: the
 * card must still work with snapshots disabled, and must never borrow another player's data.
 * @param {Object} characterData - The character being exported
 * @param {Object} clientData - Ability definitions
 * @param {Array<Object>} equippedAbilities - Abilities already represented on the card
 * @returns {Array<Object>} At most three additional auras, in saved loadout order
 */
function savedLoadoutAuras(characterData, clientData, equippedAbilities) {
    const characterId =
        characterData.sharableCharacter?.id ||
        characterData.character?.id ||
        characterData.characterSkills?.[0]?.characterID;
    if (!characterId) return [];

    const belongsToCharacter = (entry) =>
        entry?.characterID == null || String(entry.characterID) === String(characterId);
    const learned = new Map();
    for (const ability of characterData.characterAbilities || []) {
        if (!belongsToCharacter(ability) || !Number.isInteger(ability?.level) || ability.level < 1) continue;
        learned.set(ability.abilityHrid, ability);
    }
    const seen = new Set(equippedAbilities.filter(Boolean).map((ability) => ability.abilityHrid));
    const extras = [];
    const loadouts = Object.values(characterData.characterLoadoutMap || {})
        .filter(
            (loadout) => loadout && belongsToCharacter(loadout) && loadout.actionTypeHrid === '/action_types/combat'
        )
        .sort((a, b) => (a.ordinal || 0) - (b.ordinal || 0));
    for (const loadout of loadouts) {
        for (const hrid of Object.values(loadout.abilityMap || {})) {
            if (
                typeof hrid !== 'string' ||
                !/^\/abilities\/[a-z0-9_]+$/.test(hrid) ||
                seen.has(hrid) ||
                !clientData?.abilityDetailMap?.[hrid]?.isSpecialAbility ||
                !learned.has(hrid)
            ) {
                continue;
            }
            seen.add(hrid);
            extras.push(learned.get(hrid));
            if (extras.length === 3) return extras;
        }
    }
    return extras;
}

/**
 * Build character sheet segments from cached character data
 * @param {Object} characterData - Character data from dataManager or profile cache
 * @param {Object} clientData - Init client data for lookups
 * @param {Object} consumablesData - Optional character data containing consumables (for profile_shared data)
 * @param {number} combatScore - Optional combat score to include in the URL
 * @param {Object} options - Card options. `includeLoadoutAuras` adds learned auras in slots 6–8. `talismans` is the
 *   carded character's talisman records (never read off `characterData`, which for a loadout card still carries what
 *   is slotted now); `combatTalismansOnly` (default true) leaves skilling talismans out
 * @returns {Object} Character sheet segments
 */
export function buildSegmentsFromCharacterData(
    characterData,
    clientData,
    consumablesData = null,
    combatScore = null,
    options = {}
) {
    if (!characterData) {
        throw new Error('Character data is required');
    }

    // Use consumablesData if provided, otherwise try characterData
    const dataForConsumables = consumablesData || characterData;

    // Extract general info. profile_shared data carries sharableCharacter;
    // own character data keeps name/avatar/outfit on the nested character object
    const character = characterData.sharableCharacter || characterData.character || characterData;
    const name = character.name || 'Player';

    // Avatar/outfit/icon - extract from sharableCharacter first, then fall back to items
    let avatar = 'person_default';
    let outfit = 'tshirt_default';
    let nameIcon = '';
    let nameColor = '';

    // Extract from sharableCharacter object (profile_shared data)
    if (character.avatarHrid) {
        avatar = character.avatarHrid.replace('/avatars/', '');
    }
    if (character.avatarOutfitHrid) {
        outfit = character.avatarOutfitHrid.replace('/avatar_outfits/', '');
    }
    if (character.chatIconHrid) {
        nameIcon = character.chatIconHrid.replace('/chat_icons/', '');
    }

    // Try to get avatar/outfit from character items
    if (characterData.characterItems) {
        for (const item of characterData.characterItems) {
            if (item.itemLocationHrid === '/item_locations/avatar') {
                avatar = item.itemHrid.replace('/items/', '');
            } else if (item.itemLocationHrid === '/item_locations/outfit') {
                outfit = item.itemHrid.replace('/items/', '');
            } else if (item.itemLocationHrid === '/item_locations/chat_icon') {
                nameIcon = item.itemHrid.replace('/items/', '');
            }
        }
    }
    // Check wearableItemMap (for profile_shared data)
    else if (characterData.wearableItemMap) {
        if (characterData.wearableItemMap['/item_locations/avatar']) {
            avatar = characterData.wearableItemMap['/item_locations/avatar'].itemHrid.replace('/items/', '');
        }
        if (characterData.wearableItemMap['/item_locations/outfit']) {
            outfit = characterData.wearableItemMap['/item_locations/outfit'].itemHrid.replace('/items/', '');
        }
        if (characterData.wearableItemMap['/item_locations/chat_icon']) {
            nameIcon = characterData.wearableItemMap['/item_locations/chat_icon'].itemHrid.replace('/items/', '');
        }
    }

    // Name color - try to extract from character data
    if (character.chatBorderColorHrid) {
        nameColor = character.chatBorderColorHrid.replace('/chat_border_colors/', '');
    }

    const general = [
        name,
        avatar,
        outfit,
        nameIcon,
        nameColor,
        combatScore ? Math.round(combatScore * 100) / 100 : '',
    ].join(',');

    // Extract skills
    const skillMap = {};
    if (characterData.characterSkills) {
        for (const skill of characterData.characterSkills) {
            const skillName = skill.skillHrid.replace('/skills/', '');
            skillMap[skillName] = skill.level || 0;
        }
    }

    const skills = [
        skillMap.combat || '',
        skillMap.stamina || '',
        skillMap.intelligence || '',
        skillMap.attack || '',
        skillMap.defense || '',
        skillMap.melee || '',
        skillMap.ranged || '',
        skillMap.magic || '',
    ].join(',');

    // Extract equipment
    const equipmentSlots = {
        back: '',
        head: '',
        trinket: '',
        main_hand: '',
        body: '',
        off_hand: '',
        hands: '',
        legs: '',
        pouch: '',
        shoes: '',
        necklace: '',
        earrings: '',
        ring: '',
        charm: '',
        belt: '',
    };

    const slotMapping = {
        // Both characterItems (own character data) and wearableItemMap (profile_shared
        // data) carry '/item_locations/...' hrids
        '/item_locations/back': 'back',
        '/item_locations/head': 'head',
        '/item_locations/trinket': 'trinket',
        '/item_locations/main_hand': 'main_hand',
        '/item_locations/two_hand': 'main_hand',
        '/item_locations/body': 'body',
        '/item_locations/off_hand': 'off_hand',
        '/item_locations/hands': 'hands',
        '/item_locations/legs': 'legs',
        '/item_locations/pouch': 'pouch',
        '/item_locations/feet': 'shoes',
        '/item_locations/neck': 'necklace',
        '/item_locations/earrings': 'earrings',
        '/item_locations/ring': 'ring',
        '/item_locations/charm': 'charm',
        [BELT_LOCATION]: 'belt',
    };

    if (characterData.characterItems) {
        for (const item of characterData.characterItems) {
            if (item.itemLocationHrid && item.itemLocationHrid.startsWith('/item_locations/')) {
                const slot = slotMapping[item.itemLocationHrid];
                if (slot) {
                    const itemId = item.itemHrid.replace('/items/', '');
                    const enhancement = item.enhancementLevel || 0;
                    equipmentSlots[slot] = enhancement > 0 ? `${itemId}.${enhancement}` : `${itemId}.`;
                }
            }
        }
    }
    // Check for wearableItemMap (profile data from other players)
    else if (characterData.wearableItemMap) {
        for (const key in characterData.wearableItemMap) {
            const item = characterData.wearableItemMap[key];
            const slot = slotMapping[item.itemLocationHrid];
            if (slot) {
                const itemId = item.itemHrid.replace('/items/', '');
                const enhancement = item.enhancementLevel || 0;
                equipmentSlots[slot] = enhancement > 0 ? `${itemId}.${enhancement}` : `${itemId}.`;
            }
        }
    }

    const equipment = [
        equipmentSlots.back,
        equipmentSlots.head,
        equipmentSlots.trinket,
        equipmentSlots.main_hand,
        equipmentSlots.body,
        equipmentSlots.off_hand,
        equipmentSlots.hands,
        equipmentSlots.legs,
        equipmentSlots.pouch,
        equipmentSlots.shoes,
        equipmentSlots.necklace,
        equipmentSlots.earrings,
        equipmentSlots.ring,
        equipmentSlots.charm,
        equipmentSlots.belt,
    ].join(',');

    // Extract abilities
    const abilitySlots = new Array(8).fill('');

    if (characterData.combatUnit?.combatAbilities || characterData.equippedAbilities) {
        // equippedAbilities (profile data) or combatUnit.combatAbilities (own character)
        const abilities = characterData.equippedAbilities || characterData.combatUnit?.combatAbilities || [];

        // Separate special and normal abilities
        let specialAbility = null;
        const normalAbilities = [];

        for (const ability of abilities) {
            if (!ability || !ability.abilityHrid) continue;

            if (clientData?.abilityDetailMap && !clientData.abilityDetailMap[ability.abilityHrid]) {
                console.error(`[CharacterSheet] Ability not found in abilityDetailMap: ${ability.abilityHrid}`);
            }
            const isSpecial = clientData?.abilityDetailMap?.[ability.abilityHrid]?.isSpecialAbility || false;

            if (isSpecial) {
                specialAbility = ability;
            } else {
                normalAbilities.push(ability);
            }
        }

        // The sheet expects slots 1-4 normal and slot 5 special, so pad the normals to four
        // (empty slots) before the special; otherwise it lands in a normal slot.
        const orderedAbilities = [...normalAbilities.slice(0, 4)];
        while (orderedAbilities.length < 4) {
            orderedAbilities.push(null);
        }
        orderedAbilities.push(specialAbility);

        // Slots 1–5 describe the equipped bar. The external viewer has three more
        // tiles but no equipped/unequipped styling flag; keep extras after the bar.
        if (options.includeLoadoutAuras) {
            orderedAbilities.push(...savedLoadoutAuras(characterData, clientData, abilities));
        }

        orderedAbilities.forEach((ability, i) => {
            if (!ability) return;
            const abilityId = ability.abilityHrid.replace('/abilities/', '');
            const level = ability.level || 1;
            abilitySlots[i] = `${abilityId}.${level}`;
        });
    }

    const abilitiesStr = abilitySlots.join(',');

    // Extract food and drinks (consumables)
    // Use dataForConsumables (from parameter) instead of characterData
    const foodSlots = dataForConsumables.actionTypeFoodSlotsMap?.['/action_types/combat'];
    const drinkSlots = dataForConsumables.actionTypeDrinkSlotsMap?.['/action_types/combat'];
    const food = formatFoodData(foodSlots, drinkSlots);

    // Extract housing
    const housingLevels = {
        dining_room: '',
        library: '',
        dojo: '',
        armory: '',
        gym: '',
        archery_range: '',
        mystical_study: '',
    };

    const houseMapping = {
        '/house_rooms/dining_room': 'dining_room',
        '/house_rooms/library': 'library',
        '/house_rooms/dojo': 'dojo',
        '/house_rooms/armory': 'armory',
        '/house_rooms/gym': 'gym',
        '/house_rooms/archery_range': 'archery_range',
        '/house_rooms/mystical_study': 'mystical_study',
    };

    if (characterData.characterHouseRoomMap) {
        for (const [hrid, room] of Object.entries(characterData.characterHouseRoomMap)) {
            const key = houseMapping[hrid];
            if (key) {
                housingLevels[key] = room.level || '';
            }
        }
    }

    const housing = [
        housingLevels.dining_room,
        housingLevels.library,
        housingLevels.dojo,
        housingLevels.armory,
        housingLevels.gym,
        housingLevels.archery_range,
        housingLevels.mystical_study,
    ].join(',');

    // Extract achievements (6 tiers: Beginner, Novice, Adept, Veteran, Elite, Champion)
    const achievementTiers = ['Beginner', 'Novice', 'Adept', 'Veteran', 'Elite', 'Champion'];
    const achievementFlags = new Array(6).fill('0');

    if (characterData.characterAchievements && clientData?.achievementDetailMap) {
        const tierCounts = {};

        // Count completed achievements by tier
        // characterAchievements only has achievementHrid and isCompleted
        // Need to look up tierHrid from achievementDetailMap
        for (const achievement of characterData.characterAchievements) {
            // Only count completed achievements
            if (!achievement.isCompleted || !achievement.achievementHrid) {
                continue;
            }

            // Look up achievement details to get tier
            const achDetails = clientData.achievementDetailMap[achievement.achievementHrid];
            if (achDetails?.tierHrid) {
                // Extract tier name from HRID: /achievement_tiers/veteran -> Veteran
                const tierName = achDetails.tierHrid.replace('/achievement_tiers/', '');
                const tierNameCapitalized = tierName.charAt(0).toUpperCase() + tierName.slice(1);
                tierCounts[tierNameCapitalized] = (tierCounts[tierNameCapitalized] || 0) + 1;
            }
        }

        // Count total achievements per tier from achievementDetailMap
        const tierTotals = {};
        for (const achData of Object.values(clientData.achievementDetailMap)) {
            if (achData.tierHrid) {
                // Extract tier name from HRID: /achievement_tiers/veteran -> Veteran
                const tierName = achData.tierHrid.replace('/achievement_tiers/', '');
                const tierNameCapitalized = tierName.charAt(0).toUpperCase() + tierName.slice(1);
                tierTotals[tierNameCapitalized] = (tierTotals[tierNameCapitalized] || 0) + 1;
            }
        }

        // Set flags: 1 if tier is complete (have === total), 0 otherwise
        achievementTiers.forEach((tier, i) => {
            const have = tierCounts[tier] || 0;
            const total = tierTotals[tier] || 0;
            achievementFlags[i] = have > 0 && have === total ? '1' : '0';
        });
    }

    const achievements = achievementFlags.join('');

    return {
        general,
        skills,
        equipment,
        abilities: abilitiesStr,
        food,
        housing,
        achievements,
        talismans: formatTalismans(options.talismans, clientData, options.combatTalismansOnly !== false),
    };
}

export function buildUrptString(segments) {
    if (!segments) throw new Error('Segments are required to build urpt');
    const { general, skills, equipment, abilities, food, housing, achievements, talismans = ',,' } = segments;
    return [general, skills, equipment, abilities, food, housing, achievements, talismans].join(';');
}

/**
 * Format food and drink data for character sheet
 * @param {Array} foodSlots - Array of food items from actionTypeFoodSlotsMap
 * @param {Array} drinkSlots - Array of drink items from actionTypeDrinkSlotsMap
 * @returns {string} Comma-separated list of 6 item IDs (food 1-3, drink 1-3)
 */
export function formatFoodData(foodSlots, drinkSlots) {
    const slots = new Array(6).fill('');

    // Fill food slots (1-3)
    if (Array.isArray(foodSlots)) {
        foodSlots.slice(0, 3).forEach((item, i) => {
            if (item && item.itemHrid) {
                // Strip '/items/' prefix
                slots[i] = item.itemHrid.replace('/items/', '');
            }
        });
    }

    // Fill drink slots (4-6)
    if (Array.isArray(drinkSlots)) {
        drinkSlots.slice(0, 3).forEach((item, i) => {
            if (item && item.itemHrid) {
                // Strip '/items/' prefix
                slots[i + 3] = item.itemHrid.replace('/items/', '');
            }
        });
    }

    return slots.join(',');
}

/**
 * Extracts character data from the share modal and builds a render URL.
 * @param {Element} modal - Profile modal element (optional, for DOM fallback)
 * @param {string} baseUrl - Base URL for character sheet
 * @param {Object} characterData - Character data from cache (preferred)
 * @param {Object} clientData - Init client data for lookups
 * @param {Object} consumablesData - Optional character data containing consumables (for profile_shared data)
 * @param {number} combatScore - Optional combat score to include in the URL
 * @param {Object} options - Card options forwarded to the segment builder
 * @returns {string} Character sheet URL
 */
export function buildCharacterSheetLink(
    _modal = document.querySelector('.SharableProfile_modal__2OmCQ'),
    baseUrl = 'https://tib-san.gitlab.io/mwi-character-sheet/',
    characterData = null,
    clientData = null,
    consumablesData = null,
    combatScore = null,
    options = {}
) {
    let segments;

    // Prefer cached character data over DOM parsing
    if (characterData && clientData) {
        segments = buildSegmentsFromCharacterData(characterData, clientData, consumablesData, combatScore, options);
    } else {
        // DOM parsing fallback not yet implemented
        throw new Error('Character data and client data are required (DOM parsing not implemented)');
    }

    const urpt = buildUrptString(segments);
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    return `${base}?urpt=${urpt}`;
}
