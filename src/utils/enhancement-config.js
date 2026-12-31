/**
 * Enhancement Configuration Manager
 *
 * Combines auto-detected enhancing parameters with manual overrides from settings.
 * Provides single source of truth for enhancement simulator inputs.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import {
    detectEnhancingGear,
    detectEnhancingTeas,
    getEnhancingTeaLevelBonus,
    getEnhancingTeaSpeedBonus,
} from './enhancement-gear-detector.js';
import { getEnhancementMultiplier } from './enhancement-multipliers.js';
import { resolveActionContext } from './action-context.js';
import {
    SKILLING_SPECIAL_STATS,
    createLineAccumulator,
    isSpecialModifierDetail,
    scaleTalismanModifier,
    talismanStat,
    talismanStatName,
} from './talisman-bonuses.js';
import { hasTalismanData } from './patch-markers.js';
import { BLESSED_TEA_BASE_CHANCE } from './enhancement-calculator.js';
import { experienceBonusPercent, multipliesActionExperience } from './action-experience.js';
import { parseBuffActionExperience } from './experience-parser.js';

const ENHANCING_ACTION_TYPE = '/action_types/enhancing';

/**
 * The enhancing "Experience" figure the whole simulator reads as `1 + bonus / 100`: Wisdom times Action Experience
 * (the skill's own experience), folded back into one percentage, so every reader of `experienceBonus` gets the right
 * XP without knowing about the split.
 * @param {number} summed - The additive total, percent
 * @param {number} wisdom - Wisdom alone, percent
 * @param {number} skill - Skill-specific experience alone, percent
 * @returns {number} Percent
 */
function enhancingExperienceBonus(summed, wisdom, skill) {
    return multipliesActionExperience(ENHANCING_ACTION_TYPE)
        ? experienceBonusPercent(wisdom, skill, ENHANCING_ACTION_TYPE)
        : summed;
}

/**
 * Read Blessed Tea's double-jump chance out of the game's consumable data.
 * The number is a balance lever the game can move, so read it the same way the wisdom tea
 * bonus is read rather than freezing last patch's value into the source.
 * @param {Object} itemDetailMap - Item details map from init client data
 * @returns {number} Double-jump chance as a decimal (e.g. 0.01 for 1%)
 */
export function getBlessedTeaBonus(itemDetailMap) {
    const buffs = itemDetailMap?.['/items/blessed_tea']?.consumableDetail?.buffs;
    if (Array.isArray(buffs)) {
        const blessed = buffs.find((buff) => typeof buff?.typeHrid === 'string' && buff.typeHrid.includes('blessed'));
        if (blessed?.flatBoost > 0) {
            return blessed.flatBoost;
        }
    }
    return BLESSED_TEA_BASE_CHANCE;
}

/**
 * Enhancing buffs the game applies that no gear, house, tea or community reading here covers:
 * the MooPass and guild maps (both unioned into an action's buffs by the client's
 * calcSkillingActionTypeBuffsDict), the achievement map's action speed, and, for wisdom, a
 * Scroll of Wisdom. Left out, a MooPass holder's XP read 5% short and a guild speed buff never
 * reached the enhancing panel's action time, though the tracker counted it.
 *
 * Action speed from a Labyrinth scroll (active, or simulated through dataManager's scroll
 * simulation) is returned on its own as `personalSpeed` so the panel can show it as its own line;
 * `speed` does not include it.
 *
 * @param {Object} [options] - Options
 * @param {boolean} [options.includeAchievement=true] - Count the achievement map's speed; the
 *   manual bench passes its Achievement toggle here so one switch governs every achievement buff
 * @returns {{speed: number, personalSpeed: number, wisdom: number}} Percentages
 */
function getLiveOnlyEnhancingBonuses({ includeAchievement = true } = {}) {
    const charData = dataManager.characterData;
    const sumMaps = (buffTypeHrid) => {
        let total = 0;
        for (const mapName of ['mooPassActionTypeBuffsMap', 'guildActionTypeBuffsMap']) {
            const buffs = charData?.[mapName]?.['/action_types/enhancing'];
            if (!Array.isArray(buffs)) continue;
            for (const buff of buffs) {
                if (buff?.typeHrid === buffTypeHrid) total += buff.flatBoost || 0;
            }
        }
        return total;
    };
    const speed =
        sumMaps('/buff_types/action_speed') +
        (includeAchievement
            ? dataManager.getAchievementBuffFlatBoost?.('/action_types/enhancing', '/buff_types/action_speed') || 0
            : 0);
    const wisdom =
        sumMaps('/buff_types/wisdom') +
        (dataManager.getPersonalBuffFlatBoost?.('/action_types/enhancing', '/buff_types/wisdom') || 0);
    const personalSpeed =
        dataManager.getPersonalBuffFlatBoost?.('/action_types/enhancing', '/buff_types/action_speed') || 0;
    const rareFind =
        sumMaps('/buff_types/rare_find') +
        (dataManager.getPersonalBuffFlatBoost?.('/action_types/enhancing', '/buff_types/rare_find') || 0);
    return { speed: speed * 100, personalSpeed: personalSpeed * 100, wisdom: wisdom * 100, rareFind: rareFind * 100 };
}

/**
 * Get enhancing parameters (auto-detected or manual)
 *
 * Every surface that quotes what *this* character's enhancing will cost goes through here, so
 * the default has to be the character's own stats. The manual fields ship preloaded with a
 * professional enhancer's kit — level 140, a +15 celestial enhancer, ultra tea — and any field
 * still holding those shipped numbers is a field nobody chose, so it is answered from detection
 * instead. Only a field the player actually edited overrides what they really have.
 *
 * Surfaces that quote a price sweep should ask {@link
 * module:features/enhancement/enhancement-params-source.enhancementParamsFor} instead, which
 * layers the Pro-rates toggle and the own-bench rule over this. This is the layer underneath:
 * detection when auto-detect is on, the manual panel when it is off.
 *
 * @param {Object} [options]
 * @param {{equipment: Map, drinks: Array}|null} [options.actionContext=null] - Detect from this gear
 *   and these drinks (a queued row's loadout) instead of the per-skill default pick. The detected
 *   (auto) path reads all of it; manual parameters describe a bench the player typed in, and take
 *   only the talisman lines off it, which are worn, never typed.
 * @returns {Object} Enhancement parameters for simulator, tagged with `paramsSource`
 *   ('auto' | 'manual') and `manualOverrides` (labels of edited fields)
 */
export function getEnhancingParams({ actionContext = null } = {}) {
    const autoDetect = config.getSettingValue('enhanceSim_autoDetect', false);

    if (autoDetect) {
        return getAutoDetectedParams(actionContext);
    } else {
        return getManualParams({ actionContext });
    }
}

/**
 * The kit this script ships with: enhancing 145, a max Observatory, ultra and blessed tea, a
 * +15 Celestial enhancer, +10 refined Explorer's Gloves, a +10 refined chance cape and +10 everything else. It is
 * what the manual fields are preloaded with, so the "pro rates" a surface quotes and the
 * defaults the settings panel shows are one definition rather than two that can drift — the
 * shipped values passed to `readSetting` below MUST equal the `default`s in settings-schema.js
 * (enhancement-config.test.js pins the pairing field by field).
 *
 * Character-wide facts that are not part of anybody's kit — the server's community buff level,
 * the item map's blessed tea chance — still come from live data, exactly as they do for the
 * player's own numbers.
 *
 * @returns {Object} Enhancement parameters for a top-end enhancer, tagged `paramsSource: 'pro'`
 */
export function getProRatesParams() {
    return getManualParams({ useShippedDefaults: true });
}

// Detection walks the loadout and the item map, and getEnhancingParams runs once per item
// during a networth or inventory sweep. The character cannot re-gear between two items of the
// same sweep, so the answer is held briefly instead of being rebuilt hundreds of times.
const DETECTION_CACHE_MS = 1000;
let _detectionCache = null;
let _detectionCacheAt = 0;
let _detectionCacheFor = null;
let _detectionCacheVersion = null;

/**
 * Detected gear settings, memoised for a moment.
 *
 * Keyed on the character as well as the clock. A character *switch* is exactly
 * the re-gearing the time key assumes cannot happen, and for up to a second
 * after one this handed the departing character's detected kit — their
 * enhancing level, their enhancer, their teas — to whoever asked, which is the
 * whole of a networth or inventory sweep run straight after a switch.
 *
 * @returns {Object} Map of settingId → detected value
 */
function getDetectedSettingsCached() {
    const now = Date.now();
    const character = dataManager.getCurrentCharacterId?.() ?? null;
    // The buff state version moves with the worn gear, the drink slots and the running action's loadout id: each
    // changes which gear detection reads (a running enhance started with No Loadout reads the worn kit)
    const version = dataManager.getBuffStateVersion?.() ?? null;
    if (
        _detectionCache &&
        _detectionCacheFor === character &&
        _detectionCacheVersion === version &&
        now - _detectionCacheAt < DETECTION_CACHE_MS
    ) {
        return _detectionCache;
    }

    _detectionCache = getDetectedGearSettings();
    _detectionCacheAt = now;
    _detectionCacheFor = character;
    _detectionCacheVersion = version;
    return _detectionCache;
}

/**
 * Drop the memoised detection, so the next read re-inspects the character.
 * Exists for tests and for any caller that knows the loadout just changed.
 */
export function resetDetectedSettingsCache() {
    _detectionCache = null;
    _detectionCacheAt = 0;
    _detectionCacheFor = null;
    _detectionCacheVersion = null;
}

/**
 * Compare two setting values, including the compound `{ enabled, tier, level }` gear objects.
 * @param {*} a - First value
 * @param {*} b - Second value
 * @returns {boolean} True when the two describe the same setting
 */
function settingsEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;

    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
        if (a[key] !== b[key]) return false;
    }
    return true;
}

/**
 * Values a bench field shipped with before. A saved map holds every default, so a stored former default is as
 * untouched as the current one: read as a choice it would quote a stranger's bench as the player's own. The
 * schema's `formerDefaults` carries the same list (enhancement-config.test.js pins the two).
 */
export const FORMER_DEFAULTS = {
    enhanceSim_enhancingLevel: [140],
    enhanceSim_gear_gloves: [{ enabled: true, level: 12 }],
};

/**
 * @param {string} key - Setting id
 * @param {*} value - Stored value
 * @param {*} shippedDefault - The value the field ships with now
 * @returns {boolean} True when the value is a shipped one, so nobody chose it
 */
export function isShippedValue(key, value, shippedDefault) {
    return (
        settingsEqual(value, shippedDefault) ||
        (FORMER_DEFAULTS[key] || []).some((former) => settingsEqual(value, former))
    );
}

/**
 * Describe where a set of enhancing parameters came from, for display next to a prediction.
 *
 * Named fields when there are any: those are the ones worth reading back. A manual run with
 * nothing named is still a manual run, though — every field happening to match what was detected
 * does not make it a detected bench — so it says so rather than passing for the character's own.
 *
 * @param {Object} params - Result of getEnhancingParams()
 * @returns {string|null} Short label when manual params are in force, otherwise null
 */
export function describeParamsSource(params) {
    const overrides = params?.manualOverrides;
    if (Array.isArray(overrides) && overrides.length > 0) {
        const shown = overrides.slice(0, 3).join(', ');
        return overrides.length > 3
            ? `manual params: ${shown} +${overrides.length - 3} more`
            : `manual params: ${shown}`;
    }

    if (params?.paramsSource === 'manual') {
        return 'manual params: as set in the enhancement simulator';
    }

    return null;
}

/**
 * Get auto-detected enhancing parameters from character data
 * @param {{equipment: Map, drinks: Array}|null} [actionContext=null] - Gear and drinks to detect
 *   from; the per-skill default pick when omitted
 * @returns {Object} Auto-detected parameters
 */
export function getAutoDetectedParams(actionContext = null) {
    // The gear the character would be wearing to enhance, not whatever is on
    // them at this instant. Somebody in combat kit reading their enhancing
    // costs off a battleaxe gets a run nobody would ever make; the loadout is
    // what they actually enhance in. Skill-specific default first, then the
    // all-skills default, then anything saved, then what is worn.
    const { equipment, drinks: drinkSlots } = actionContext ?? resolveActionContext('/action_types/enhancing');
    const skills = dataManager.getSkills();
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};

    // Detect gear from equipped items only
    const gear = detectEnhancingGear(equipment, itemDetailMap);

    // Detect drink concentration from equipment (Guzzling Pouch)
    // IMPORTANT: Only scan equipped items, not entire inventory
    let drinkConcentration = 0;
    const itemsToScan = equipment ? Array.from(equipment.values()).filter((item) => item && item.itemHrid) : [];

    for (const item of itemsToScan) {
        const itemDetails = itemDetailMap[item.itemHrid];
        if (!itemDetails?.equipmentDetail?.noncombatStats?.drinkConcentration) continue;

        const concentration = itemDetails.equipmentDetail.noncombatStats.drinkConcentration;
        const enhancementLevel = item.enhancementLevel || 0;
        const multiplier = getEnhancementMultiplier(itemDetails, enhancementLevel);
        const scaledConcentration = concentration * 100 * multiplier;

        // Only keep the highest concentration (shouldn't have multiple, but just in case)
        if (scaledConcentration > drinkConcentration) {
            drinkConcentration = scaledConcentration;
        }
    }

    // Detect teas
    const teas = detectEnhancingTeas(drinkSlots, itemDetailMap);

    // Get tea level bonus (base, then scale with concentration)
    const baseTeaLevel = getEnhancingTeaLevelBonus(teas);
    const teaLevelBonus = baseTeaLevel > 0 ? baseTeaLevel * (1 + drinkConcentration / 100) : 0;

    // Get tea speed bonus (base, then scale with concentration)
    const baseTeaSpeed = getEnhancingTeaSpeedBonus(teas);
    const teaSpeedBonus = baseTeaSpeed > 0 ? baseTeaSpeed * (1 + drinkConcentration / 100) : 0;

    // Get tea wisdom bonus (base, then scale with concentration)
    // Wisdom Tea/Coffee provide 12% wisdom, scales with drink concentration
    let baseTeaWisdom = 0;
    if (drinkSlots && drinkSlots.length > 0) {
        for (const drink of drinkSlots) {
            if (!drink || !drink.itemHrid) continue;
            const drinkDetails = itemDetailMap[drink.itemHrid];
            if (!drinkDetails?.consumableDetail?.buffs) continue;

            const wisdomBuff = drinkDetails.consumableDetail.buffs.find(
                (buff) => buff.typeHrid === '/buff_types/wisdom'
            );

            if (wisdomBuff && wisdomBuff.flatBoost) {
                baseTeaWisdom += wisdomBuff.flatBoost * 100; // Convert to percentage
            }
        }
    }
    const teaWisdomBonus = baseTeaWisdom > 0 ? baseTeaWisdom * (1 + drinkConcentration / 100) : 0;

    // Get Enhancing skill level
    const enhancingSkill = skills?.find((s) => s.skillHrid === '/skills/enhancing');
    if (!enhancingSkill) {
        console.error('[EnhancementConfig] Skill not found: /skills/enhancing');
    }
    const enhancingLevel = enhancingSkill?.level || 1;

    // Get Observatory house room level (enhancing uses observatory, NOT laboratory!)
    const houseLevel = dataManager.getHouseRoomLevel('/house_rooms/observatory');

    // Calculate global house buffs from ALL house rooms
    // Rare Find: 0.2% base + 0.2% per level (per room, only if level >= 1)
    // Wisdom: 0.05% base + 0.05% per level (per room, only if level >= 1)
    const houseRooms = dataManager.getHouseRooms();
    let houseRareFindBonus = 0;
    let houseWisdomBonus = 0;

    for (const [_hrid, room] of houseRooms) {
        const level = room.level || 0;
        if (level >= 1) {
            // Each room: 0.2% per level (NOT 0.2% base + 0.2% per level)
            houseRareFindBonus += 0.2 * level;
            // Each room: 0.05% per level (NOT 0.05% base + 0.05% per level)
            houseWisdomBonus += 0.05 * level;
        }
    }

    // Get Enhancing Speed community buff level
    const communityBuffLevel = dataManager.getCommunityBuffLevel('/community_buff_types/enhancing_speed');
    // Formula: 20% base + 0.5% per level
    const communitySpeedBonus = communityBuffLevel > 0 ? 20 + (communityBuffLevel - 1) * 0.5 : 0;

    // Get Experience (Wisdom) community buff level
    const communityWisdomLevel = dataManager.getCommunityBuffLevel('/community_buff_types/experience');
    // Formula: 20% base + 0.5% per level (same as other community buffs)
    const communityWisdomBonus = communityWisdomLevel > 0 ? 20 + (communityWisdomLevel - 1) * 0.5 : 0;

    const achievementWisdomBonus =
        dataManager.getAchievementBuffFlatBoost('/action_types/enhancing', '/buff_types/wisdom') * 100;
    const achievementRareFindBonus =
        dataManager.getAchievementBuffFlatBoost('/action_types/enhancing', '/buff_types/rare_find') * 100;

    // Calculate total success rate bonus
    // Equipment + house + achievement
    const houseSuccessBonus = houseLevel * 0.05; // 0.05% per level for success
    const equipmentSuccessBonus = gear.toolBonus;
    const achievementSuccessBonus =
        dataManager.getAchievementBuffRatioBoost('/action_types/enhancing', '/buff_types/enhancing_success') * 100;
    const totalSuccessBonus = equipmentSuccessBonus + houseSuccessBonus + achievementSuccessBonus;

    // Calculate total speed bonus
    // Speed bonus (from equipment) + house bonus (1% per level) + community buff + tea speed
    const houseSpeedBonus = houseLevel * 1.0; // 1% per level for action speed
    const live = getLiveOnlyEnhancingBonuses();
    const totalSpeedBonus =
        gear.speedBonus + houseSpeedBonus + communitySpeedBonus + teaSpeedBonus + live.speed + live.personalSpeed;

    // Calculate total experience bonus
    // Equipment + house wisdom + tea wisdom + community wisdom + achievement wisdom + MooPass/guild/scroll
    const totalExperienceBonus =
        gear.experienceBonus +
        houseWisdomBonus +
        teaWisdomBonus +
        communityWisdomBonus +
        achievementWisdomBonus +
        live.wisdom;
    // The gear's skill-specific part (and any action_experience buff) multiplies with the rest
    const skillExperienceBonus = gear.skillExperienceBonus + parseBuffActionExperience(ENHANCING_ACTION_TYPE);
    const wisdomExperienceBonus = totalExperienceBonus - gear.skillExperienceBonus;

    // Calculate guzzling bonus multiplier (1.0 at level 0, scales with drink concentration)
    const guzzlingBonus = 1 + drinkConcentration / 100;

    return {
        // Core values for calculations
        enhancingLevel: enhancingLevel + teaLevelBonus, // Base level + tea bonus
        houseLevel: houseLevel,
        toolBonus: totalSuccessBonus, // Tool + house combined
        speedBonus: totalSpeedBonus, // Speed + house + community + tea combined
        // Equipment + house rooms + achievements + MooPass/guild/seal
        rareFindBonus: gear.rareFindBonus + houseRareFindBonus + achievementRareFindBonus + live.rareFind,
        experienceBonus: enhancingExperienceBonus(totalExperienceBonus, wisdomExperienceBonus, skillExperienceBonus), // Experience (equipment + house + tea + community wisdom; Wisdom x skill XP)
        wisdomExperienceBonus: wisdomExperienceBonus, // For display: Wisdom alone
        skillExperienceBonus: skillExperienceBonus, // For display: the skill's own experience (multiplies with Wisdom)
        guzzlingBonus: guzzlingBonus, // Drink concentration multiplier for blessed tea
        blessedTeaBonus: getBlessedTeaBonus(itemDetailMap), // Double-jump chance from item data
        // Talisman Specials: the share of this gear's talisman lines, as decimals
        conservation: talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation),
        epiphany: talismanStat(equipment, SKILLING_SPECIAL_STATS.epiphany),
        teas: teas,

        // Display info (for UI) - show best item per slot
        toolSlot: gear.toolSlot,
        bodySlot: gear.bodySlot,
        legsSlot: gear.legsSlot,
        handsSlot: gear.handsSlot,
        detectedTeaBonus: teaLevelBonus,
        communityBuffLevel: communityBuffLevel, // For display (speed)
        communitySpeedBonus: communitySpeedBonus, // For display
        communityWisdomLevel: communityWisdomLevel, // For display
        communityWisdomBonus: communityWisdomBonus, // For display
        achievementWisdomBonus: achievementWisdomBonus, // For display
        teaSpeedBonus: teaSpeedBonus, // For display
        teaWisdomBonus: teaWisdomBonus, // For display
        otherSpeedBonus: live.speed, // For display: MooPass, guild, achievement
        otherRareFindBonus: live.rareFind, // For display: MooPass, guild, Seal of Rare Find
        personalSpeedBonus: live.personalSpeed, // For display: Labyrinth scroll
        otherWisdomBonus: live.wisdom, // For display: MooPass, guild, Scroll of Wisdom
        drinkConcentration: drinkConcentration, // For display
        houseRareFindBonus: houseRareFindBonus, // For display
        achievementRareFindBonus: achievementRareFindBonus, // For display
        houseWisdomBonus: houseWisdomBonus, // For display
        equipmentRareFind: gear.rareFindBonus, // For display
        equipmentExperience: gear.experienceBonus, // For display
        equipmentSuccessBonus: equipmentSuccessBonus, // For display
        houseSuccessBonus: houseSuccessBonus, // For display
        achievementSuccessBonus: achievementSuccessBonus, // For display
        equipmentSpeedBonus: gear.speedBonus, // For display
        houseSpeedBonus: houseSpeedBonus, // For display
        slotBreakdown: gear.slotBreakdown || [], // Per-item breakdown for display
        paramsSource: 'auto', // Everything above came from this character
        manualOverrides: [], // Nothing was overridden
    };
}

/**
 * Detect current character's enhancing gear and return values mapped to setting keys.
 * Used by settings UI to populate gear inputs when auto-detect is toggled on.
 * @returns {Object} Map of settingId → detected value
 */
export function getDetectedGearSettings() {
    const { equipment, drinks: drinkSlots } = resolveActionContext('/action_types/enhancing');
    const skills = dataManager.getSkills();

    const result = {};

    // Enhancing level
    const enhancingSkill = skills?.find((s) => s.skillHrid === '/skills/enhancing');
    result.enhanceSim_enhancingLevel = enhancingSkill?.level || 1;

    // Observatory
    result.enhanceSim_houseLevel = dataManager.getHouseRoomLevel('/house_rooms/observatory');

    // Community buff
    const communityLevel = dataManager.getCommunityBuffLevel('/community_buff_types/enhancing_speed');
    result.enhanceSim_communityBuff = { enabled: true, level: communityLevel };

    // Achievement
    // The one toggle also gates achievement wisdom, rare find and speed, so any of those turns it on
    result.enhanceSim_achievement =
        dataManager.getAchievementBuffRatioBoost('/action_types/enhancing', '/buff_types/enhancing_success') > 0 ||
        ['wisdom', 'rare_find', 'action_speed'].some(
            (buff) => dataManager.getAchievementBuffFlatBoost('/action_types/enhancing', `/buff_types/${buff}`) > 0
        );

    // Tea detection
    const teaMap = {
        '/items/ultra_enhancing_tea': 'ultra',
        '/items/super_enhancing_tea': 'super',
        '/items/enhancing_tea': 'basic',
    };
    let detectedTea = 'none';
    let hasBlessed = false;
    if (drinkSlots) {
        for (const drink of drinkSlots) {
            if (!drink?.itemHrid) continue;
            if (teaMap[drink.itemHrid]) detectedTea = teaMap[drink.itemHrid];
            if (drink.itemHrid === '/items/blessed_tea') hasBlessed = true;
        }
    }
    result.enhanceSim_tea = detectedTea;
    result.enhanceSim_blessedTea = hasBlessed;

    // Gear detection — match equipped items to known gear HRIDs
    const ENHANCER_HRIDS = {
        '/items/cheese_enhancer': 'cheese',
        '/items/verdant_enhancer': 'verdant',
        '/items/azure_enhancer': 'azure',
        '/items/burble_enhancer': 'burble',
        '/items/crimson_enhancer': 'crimson',
        '/items/rainbow_enhancer': 'rainbow',
        '/items/holy_enhancer': 'holy',
        '/items/celestial_enhancer': 'celestial',
    };
    const CAPE_HRIDS = {
        '/items/chance_cape': 'normal',
        '/items/chance_cape_refined': 'refined',
    };
    const CHARM_HRIDS = {
        '/items/trainee_enhancing_charm': 'trainee',
        '/items/basic_enhancing_charm': 'basic',
        '/items/advanced_enhancing_charm': 'advanced',
        '/items/expert_enhancing_charm': 'expert',
        '/items/master_enhancing_charm': 'master',
        '/items/grandmaster_enhancing_charm': 'grandmaster',
    };
    const GLOVES_HRIDS = {
        '/items/enchanted_gloves': '',
        '/items/explorers_gloves': 'explorers',
        '/items/explorers_gloves_refined': 'explorers_refined',
    };
    const FIXED_HRIDS = {
        '/items/enhancers_top': 'top',
        '/items/enhancers_bottoms': 'bottoms',
        '/items/guzzling_pouch': 'guzzling',
    };
    const NECK_HRIDS = {
        '/items/philosophers_necklace': 'philo',
        '/items/necklace_of_speed': 'speed',
        '/items/necklace_of_wisdom': 'wisdom',
    };
    const RING_HRIDS = {
        '/items/philosophers_ring': 'philo',
        '/items/ring_of_rare_find': 'rarefind',
    };
    const EARRING_HRIDS = {
        '/items/philosophers_earrings': 'philo',
        '/items/earrings_of_rare_find': 'rarefind',
    };

    // Default all gear to disabled (not detected)
    result.enhanceSim_gear_enhancer = { enabled: false, tier: 'celestial', level: 0 };
    result.enhanceSim_gear_gloves = { enabled: false, level: 0 };
    result.enhanceSim_gear_top = { enabled: false, level: 0 };
    result.enhanceSim_gear_bottoms = { enabled: false, level: 0 };
    result.enhanceSim_gear_neck = { enabled: false, tier: 'philo', level: 0 };
    result.enhanceSim_gear_ring = { enabled: false, tier: 'philo', level: 0 };
    result.enhanceSim_gear_earring = { enabled: false, tier: 'philo', level: 0 };
    result.enhanceSim_gear_cape = { enabled: false, tier: 'normal', level: 0 };
    result.enhanceSim_gear_guzzling = { enabled: false, level: 0 };
    result.enhanceSim_gear_charm = { enabled: false, tier: 'grandmaster', level: 0 };

    if (equipment) {
        for (const item of equipment.values()) {
            if (!item?.itemHrid) continue;
            const hrid = item.itemHrid;
            const enhLevel = item.enhancementLevel || 0;

            if (ENHANCER_HRIDS[hrid]) {
                result.enhanceSim_gear_enhancer = { enabled: true, tier: ENHANCER_HRIDS[hrid], level: enhLevel };
            } else if (CAPE_HRIDS[hrid]) {
                result.enhanceSim_gear_cape = { enabled: true, tier: CAPE_HRIDS[hrid], level: enhLevel };
            } else if (CHARM_HRIDS[hrid]) {
                result.enhanceSim_gear_charm = { enabled: true, tier: CHARM_HRIDS[hrid], level: enhLevel };
            } else if (NECK_HRIDS[hrid]) {
                result.enhanceSim_gear_neck = { enabled: true, tier: NECK_HRIDS[hrid], level: enhLevel };
            } else if (RING_HRIDS[hrid]) {
                result.enhanceSim_gear_ring = { enabled: true, tier: RING_HRIDS[hrid], level: enhLevel };
            } else if (EARRING_HRIDS[hrid]) {
                result.enhanceSim_gear_earring = { enabled: true, tier: EARRING_HRIDS[hrid], level: enhLevel };
            } else if (hrid in GLOVES_HRIDS) {
                // Enchanted carries no tier key, the shape every saved value had before there was a choice
                const tier = GLOVES_HRIDS[hrid];
                result.enhanceSim_gear_gloves = { enabled: true, ...(tier && { tier }), level: enhLevel };
            } else if (FIXED_HRIDS[hrid]) {
                const slot = FIXED_HRIDS[hrid];
                result[`enhanceSim_gear_${slot}`] = { enabled: true, level: enhLevel };
            }
        }
    }

    return result;
}

/**
 * Get manual enhancing parameters from gear-based config settings
 * @param {Object} [options] - Options
 * @param {boolean} [options.useShippedDefaults=false] - The "pro rates" run, which nothing the character has can
 *   change: every field is the value it ships with, or, with "Pro rates use the settings below" on, what the player
 *   typed there (an untouched field is still the shipped value)
 * @returns {Object} Manual parameters
 */
function getManualParams({ useShippedDefaults = false, actionContext = null } = {}) {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};

    // What this character actually has. Used to fill in every manual field the player never
    // touched, so an untouched panel quotes their own run rather than a stranger's.
    let detectedSettings = {};
    try {
        // With no character loaded there is nothing to detect, and "detected" would read as
        // "owns nothing" — worse than the shipped defaults. Fall back to those instead.
        // A pro-rates run answers from the shipped kit throughout, so it never asks.
        if (!useShippedDefaults && dataManager.getSkills()?.length) {
            detectedSettings = getDetectedSettingsCached();
        }
    } catch (error) {
        console.error('[EnhancementConfig] Gear detection failed, using saved settings:', error);
    }

    const manualOverrides = [];
    const proUsesSettings = useShippedDefaults && config.getSettingValue('enhanceSim_proCustom', false) === true;

    /**
     * Read a manual setting.
     * @param {string} key - Setting id
     * @param {*} shippedDefault - The value this field ships with
     * @param {string} [label] - Human name, listed when the field overrides detection
     * @returns {*} The value to simulate with
     */
    const readSetting = (key, shippedDefault, label) => {
        // A value the player typed in the settings panel is theirs, whatever it equals
        const typedByPlayer = config.getSettingEntry?.(key)?.typed === true;
        const isUntouched = (value) => !typedByPlayer && isShippedValue(key, value, shippedDefault);

        // Pro rates never read the character: the shipped kit, or the player's own pro setup typed in the fields
        if (useShippedDefaults) {
            if (!proUsesSettings) return shippedDefault;
            const typed = config.getSettingValue(key, shippedDefault);
            return isUntouched(typed) ? shippedDefault : typed;
        }

        const stored = config.getSettingValue(key, shippedDefault);
        const detectedValue = detectedSettings[key];

        const untouched = isUntouched(stored);
        if (detectedValue === undefined) {
            return untouched ? shippedDefault : stored;
        }
        // Untouched shipped default: nobody chose this, so answer from the character
        if (untouched) {
            return detectedValue;
        }
        if (label && !settingsEqual(stored, detectedValue)) {
            manualOverrides.push(label);
        }
        return stored;
    };

    const getValue = readSetting;

    // --- ENHANCING ---
    const houseLevel = getValue('enhanceSim_houseLevel', 8, 'Observatory level');
    const baseEnhancingLevel = getValue('enhanceSim_enhancingLevel', 145, 'Enhancing level');

    // --- TEA ---
    const teaSelection = getValue('enhanceSim_tea', 'ultra', 'Tea');
    const teas = {
        enhancing: teaSelection === 'basic',
        superEnhancing: teaSelection === 'super',
        ultraEnhancing: teaSelection === 'ultra',
        blessed: getValue('enhanceSim_blessedTea', true, 'Blessed tea'),
    };
    const teaLevelBonus =
        teaSelection === 'ultra' ? 8 : teaSelection === 'super' ? 6 : teaSelection === 'basic' ? 3 : 0;
    const teaSpeedBonus =
        teaSelection === 'ultra' ? 6 : teaSelection === 'super' ? 4 : teaSelection === 'basic' ? 2 : 0;

    // --- GEAR ---
    const ENHANCER_TIERS = {
        cheese: '/items/cheese_enhancer',
        verdant: '/items/verdant_enhancer',
        azure: '/items/azure_enhancer',
        burble: '/items/burble_enhancer',
        crimson: '/items/crimson_enhancer',
        rainbow: '/items/rainbow_enhancer',
        holy: '/items/holy_enhancer',
        celestial: '/items/celestial_enhancer',
    };
    const CAPE_TIERS = {
        normal: '/items/chance_cape',
        refined: '/items/chance_cape_refined',
    };
    const CHARM_TIERS = {
        trainee: '/items/trainee_enhancing_charm',
        basic: '/items/basic_enhancing_charm',
        advanced: '/items/advanced_enhancing_charm',
        expert: '/items/expert_enhancing_charm',
        master: '/items/master_enhancing_charm',
        grandmaster: '/items/grandmaster_enhancing_charm',
    };
    const GLOVES_TIERS = {
        explorers: '/items/explorers_gloves',
        explorers_refined: '/items/explorers_gloves_refined',
    };
    const FIXED_GEAR = {
        top: '/items/enhancers_top',
        bottoms: '/items/enhancers_bottoms',
        guzzling: '/items/guzzling_pouch',
    };
    const NECK_TIERS = {
        philo: '/items/philosophers_necklace',
        speed: '/items/necklace_of_speed',
        wisdom: '/items/necklace_of_wisdom',
    };
    const RING_TIERS = {
        philo: '/items/philosophers_ring',
        rarefind: '/items/ring_of_rare_find',
    };
    const EARRING_TIERS = {
        philo: '/items/philosophers_earrings',
        rarefind: '/items/earrings_of_rare_find',
    };

    // Helper to read compound gear setting
    const getGear = (key, defaults, label) => {
        const val = readSetting(key, defaults, label);
        // Handle both object (new format) and missing/null
        if (val && typeof val === 'object') return val;
        return defaults;
    };

    // Calculate bonuses from each gear slot
    let equipmentSuccessBonus = 0;
    let equipmentSpeedBonus = 0;
    let equipmentRareFind = 0;
    let equipmentExperience = 0;
    let equipmentSkillExperience = 0;
    let drinkConcentration = 0;
    const slotBreakdown = [];

    // Enhancer
    const enhancer = getGear('enhanceSim_gear_enhancer', { enabled: true, tier: 'celestial', level: 15 }, 'Enhancer');
    if (enhancer.enabled) {
        const hrid = ENHANCER_TIERS[enhancer.tier] || ENHANCER_TIERS.celestial;
        const bonus = getGearSlotBonus(hrid, enhancer.level, itemDetailMap);
        equipmentSuccessBonus += bonus.success;
        equipmentSpeedBonus += bonus.speed;
        equipmentRareFind += bonus.rareFind;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[hrid];
        slotBreakdown.push({
            name: details?.name || 'Enhancer',
            enhancementLevel: enhancer.level,
            success: bonus.success,
            speed: bonus.speed,
            rareFind: bonus.rareFind,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Gloves
    const gloves = getGear('enhanceSim_gear_gloves', { enabled: true, tier: 'explorers_refined', level: 10 }, 'Gloves');
    if (gloves.enabled) {
        // No tier is Enchanted; so is a type this server does not have yet
        const chosen = GLOVES_TIERS[gloves.tier];
        const hrid = itemDetailMap[chosen] ? chosen : '/items/enchanted_gloves';
        const bonus = getGearSlotBonus(hrid, gloves.level, itemDetailMap);
        equipmentSpeedBonus += bonus.speed;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[hrid];
        slotBreakdown.push({
            name: details?.name || 'Gloves',
            enhancementLevel: gloves.level,
            success: 0,
            speed: bonus.speed,
            rareFind: 0,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Top
    const top = getGear('enhanceSim_gear_top', { enabled: true, level: 10 }, 'Top');
    if (top.enabled) {
        const bonus = getGearSlotBonus(FIXED_GEAR.top, top.level, itemDetailMap);
        equipmentSpeedBonus += bonus.speed;
        equipmentRareFind += bonus.rareFind;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[FIXED_GEAR.top];
        slotBreakdown.push({
            name: details?.name || 'Top',
            enhancementLevel: top.level,
            success: 0,
            speed: bonus.speed,
            rareFind: bonus.rareFind,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Bottoms
    const bottoms = getGear('enhanceSim_gear_bottoms', { enabled: true, level: 10 }, 'Bottoms');
    if (bottoms.enabled) {
        const bonus = getGearSlotBonus(FIXED_GEAR.bottoms, bottoms.level, itemDetailMap);
        equipmentSpeedBonus += bonus.speed;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[FIXED_GEAR.bottoms];
        slotBreakdown.push({
            name: details?.name || 'Bottoms',
            enhancementLevel: bottoms.level,
            success: 0,
            speed: bonus.speed,
            rareFind: 0,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Neck
    const neck = getGear('enhanceSim_gear_neck', { enabled: true, tier: 'philo', level: 10 }, 'Necklace');
    if (neck.enabled) {
        const hrid = NECK_TIERS[neck.tier] || NECK_TIERS.philo;
        const bonus = getGearSlotBonus(hrid, neck.level, itemDetailMap);
        equipmentSuccessBonus += bonus.success;
        equipmentSpeedBonus += bonus.speed;
        equipmentRareFind += bonus.rareFind;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[hrid];
        slotBreakdown.push({
            name: details?.name || 'Necklace',
            enhancementLevel: neck.level,
            success: bonus.success,
            speed: bonus.speed,
            rareFind: bonus.rareFind,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Ring
    const ring = getGear('enhanceSim_gear_ring', { enabled: true, tier: 'philo', level: 10 }, 'Ring');
    if (ring.enabled) {
        const hrid = RING_TIERS[ring.tier] || RING_TIERS.philo;
        const bonus = getGearSlotBonus(hrid, ring.level, itemDetailMap);
        equipmentSuccessBonus += bonus.success;
        equipmentSpeedBonus += bonus.speed;
        equipmentRareFind += bonus.rareFind;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[hrid];
        slotBreakdown.push({
            name: details?.name || 'Ring',
            enhancementLevel: ring.level,
            success: bonus.success,
            speed: bonus.speed,
            rareFind: bonus.rareFind,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Earring
    const earring = getGear('enhanceSim_gear_earring', { enabled: true, tier: 'philo', level: 10 }, 'Earrings');
    if (earring.enabled) {
        const hrid = EARRING_TIERS[earring.tier] || EARRING_TIERS.philo;
        const bonus = getGearSlotBonus(hrid, earring.level, itemDetailMap);
        equipmentSuccessBonus += bonus.success;
        equipmentSpeedBonus += bonus.speed;
        equipmentRareFind += bonus.rareFind;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[hrid];
        slotBreakdown.push({
            name: details?.name || 'Earrings',
            enhancementLevel: earring.level,
            success: bonus.success,
            speed: bonus.speed,
            rareFind: bonus.rareFind,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Cape
    const cape = getGear('enhanceSim_gear_cape', { enabled: true, tier: 'refined', level: 10 }, 'Cape');
    if (cape.enabled) {
        const hrid = CAPE_TIERS[cape.tier] || CAPE_TIERS.normal;
        const bonus = getGearSlotBonus(hrid, cape.level, itemDetailMap);
        equipmentSuccessBonus += bonus.success;
        equipmentSpeedBonus += bonus.speed;
        equipmentRareFind += bonus.rareFind;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[hrid];
        slotBreakdown.push({
            name: details?.name || 'Cape',
            enhancementLevel: cape.level,
            success: bonus.success,
            speed: bonus.speed,
            rareFind: bonus.rareFind,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Guzzling Pouch (provides drink concentration)
    const guzzling = getGear('enhanceSim_gear_guzzling', { enabled: true, level: 10 }, 'Guzzling Pouch');
    if (guzzling.enabled) {
        const bonus = getGearSlotBonus(FIXED_GEAR.guzzling, guzzling.level, itemDetailMap);
        drinkConcentration = bonus.drinkConc;
    }

    // Charm (provides experience/wisdom bonus)
    const charm = getGear('enhanceSim_gear_charm', { enabled: true, tier: 'grandmaster', level: 0 }, 'Charm');
    if (charm.enabled) {
        const hrid = CHARM_TIERS[charm.tier] || CHARM_TIERS.grandmaster;
        const bonus = getGearSlotBonus(hrid, charm.level, itemDetailMap);
        equipmentSuccessBonus += bonus.success;
        equipmentSpeedBonus += bonus.speed;
        equipmentRareFind += bonus.rareFind;
        equipmentExperience += bonus.experience;
        equipmentSkillExperience += bonus.skillExperience;
        const details = itemDetailMap[hrid];
        slotBreakdown.push({
            name: details?.name || 'Charm',
            enhancementLevel: charm.level,
            success: bonus.success,
            speed: bonus.speed,
            rareFind: bonus.rareFind,
            experience: bonus.experience,
            skillExperience: bonus.skillExperience,
        });
    }

    // Talismans are worn, not typed into the simulator: a manual bench takes the character's own, and the Pro kit only
    // the ones its two ticks give it (it describes a professional's bench, not this character's belt)
    const talismans = useShippedDefaults ? proKitTalismans() : ownEnhancingTalismans(actionContext);
    if (talismans.speed > 0 || talismans.rareFind > 0 || talismans.experience > 0) {
        equipmentSpeedBonus += talismans.speed;
        equipmentRareFind += talismans.rareFind;
        equipmentExperience += talismans.experience;
        equipmentSkillExperience += talismans.skillExperience;
        slotBreakdown.push({
            name: 'Talismans',
            enhancementLevel: 0,
            success: 0,
            speed: talismans.speed,
            rareFind: talismans.rareFind,
            experience: talismans.experience,
            skillExperience: talismans.skillExperience,
        });
    }

    // --- COMMUNITY BUFF ---
    const communityBuff = getGear('enhanceSim_communityBuff', { enabled: true, level: 1 }, 'Community buff');
    let communityBuffLevel;
    if (communityBuff.enabled) {
        // Checked = auto-detect from game
        communityBuffLevel = dataManager.getCommunityBuffLevel('/community_buff_types/enhancing_speed');
    } else {
        communityBuffLevel = communityBuff.level;
    }
    const communitySpeedBonus = communityBuffLevel > 0 ? 20 + (communityBuffLevel - 1) * 0.5 : 0;

    // --- ACHIEVEMENT ---
    // The toggle only says whether to count the achievement buff; how big it is comes from the
    // character's own data, the same source auto-detect reads, so the two modes cannot drift.
    const achievementEnabled = getValue('enhanceSim_achievement', true, 'Achievement');
    const achievementSuccessBonus = achievementEnabled
        ? dataManager.getAchievementBuffRatioBoost('/action_types/enhancing', '/buff_types/enhancing_success') * 100
        : 0;

    // --- HOUSE BONUSES ---
    const houseSpeedBonus = houseLevel * 1.0;
    const houseSuccessBonus = houseLevel * 0.05;

    // House rare find and wisdom: 0.2% and 0.05% per level per room (same as auto-detect)
    const houseRooms = dataManager.getHouseRooms();
    let houseRareFindBonus = 0;
    let houseWisdomBonus = 0;
    for (const [_hrid, room] of houseRooms) {
        const level = room.level || 0;
        if (level >= 1) {
            houseRareFindBonus += 0.2 * level;
            houseWisdomBonus += 0.05 * level;
        }
    }
    const achievementRareFindBonus = achievementEnabled
        ? dataManager.getAchievementBuffFlatBoost('/action_types/enhancing', '/buff_types/rare_find') * 100
        : 0;

    // --- SCALE TEA BONUSES WITH DRINK CONCENTRATION ---
    const scaledTeaLevelBonus = teaLevelBonus > 0 ? teaLevelBonus * (1 + drinkConcentration / 100) : 0;
    const scaledTeaSpeedBonus = teaSpeedBonus > 0 ? teaSpeedBonus * (1 + drinkConcentration / 100) : 0;

    // Tea wisdom bonus (Wisdom Tea/Coffee provide 12% wisdom, scales with drink concentration)
    // The same drinks detection reads the tea and blessed tea from: the enhancing loadout's, and only those in
    // stock or still running. The raw slots counted a Wisdom Tea that had run out
    let baseTeaWisdom = 0;
    let drinkSlots;
    try {
        drinkSlots = resolveActionContext('/action_types/enhancing').drinks;
    } catch {
        drinkSlots = dataManager.getActionDrinkSlots('/action_types/enhancing');
    }
    if (drinkSlots && drinkSlots.length > 0) {
        for (const drink of drinkSlots) {
            if (!drink || !drink.itemHrid) continue;
            const drinkDetails = itemDetailMap[drink.itemHrid];
            if (!drinkDetails?.consumableDetail?.buffs) continue;
            const wisdomBuff = drinkDetails.consumableDetail.buffs.find(
                (buff) => buff.typeHrid === '/buff_types/wisdom'
            );
            if (wisdomBuff && wisdomBuff.flatBoost) {
                baseTeaWisdom += wisdomBuff.flatBoost * 100;
            }
        }
    }
    const teaWisdomBonus = baseTeaWisdom > 0 ? baseTeaWisdom * (1 + drinkConcentration / 100) : 0;

    // Community wisdom buff
    const communityWisdomLevel = dataManager.getCommunityBuffLevel('/community_buff_types/experience');
    const communityWisdomBonus = communityWisdomLevel > 0 ? 20 + (communityWisdomLevel - 1) * 0.5 : 0;

    // Achievement wisdom buff, behind the same Achievement toggle as its success buff
    const achievementWisdomBonus = achievementEnabled
        ? dataManager.getAchievementBuffFlatBoost('/action_types/enhancing', '/buff_types/wisdom') * 100
        : 0;

    // MooPass, guild and scroll buffs belong to the character, not the kit, so the pro bench
    // leaves them out. Achievement speed follows the Achievement toggle like the rest.
    const live = useShippedDefaults
        ? { speed: 0, personalSpeed: 0, wisdom: 0, rareFind: 0 }
        : getLiveOnlyEnhancingBonuses({ includeAchievement: achievementEnabled });

    // --- TOTALS ---
    const totalToolBonus = equipmentSuccessBonus + houseSuccessBonus + achievementSuccessBonus;
    const totalSpeedBonus =
        equipmentSpeedBonus +
        houseSpeedBonus +
        communitySpeedBonus +
        scaledTeaSpeedBonus +
        live.speed +
        live.personalSpeed;
    const totalExperienceBonus =
        equipmentExperience +
        houseWisdomBonus +
        teaWisdomBonus +
        communityWisdomBonus +
        achievementWisdomBonus +
        live.wisdom;
    // The kit's skill-specific part multiplies with the rest (see the auto-detect path)
    const wisdomExperienceBonus = totalExperienceBonus - equipmentSkillExperience;
    const skillExperienceBonus =
        equipmentSkillExperience + (useShippedDefaults ? 0 : parseBuffActionExperience(ENHANCING_ACTION_TYPE));
    const guzzlingBonus = 1 + drinkConcentration / 100;

    return {
        enhancingLevel: baseEnhancingLevel + scaledTeaLevelBonus,
        houseLevel: houseLevel,
        toolBonus: totalToolBonus,
        speedBonus: totalSpeedBonus,
        rareFindBonus: equipmentRareFind + houseRareFindBonus + achievementRareFindBonus + live.rareFind,
        experienceBonus: enhancingExperienceBonus(totalExperienceBonus, wisdomExperienceBonus, skillExperienceBonus),
        wisdomExperienceBonus: wisdomExperienceBonus,
        skillExperienceBonus: skillExperienceBonus,
        guzzlingBonus: guzzlingBonus,
        blessedTeaBonus: getBlessedTeaBonus(itemDetailMap), // Double-jump chance from item data
        conservation: talismans.conservation,
        epiphany: talismans.epiphany,
        teas: teas,

        // Display info for manual mode
        toolSlot: null,
        bodySlot: null,
        legsSlot: null,
        handsSlot: null,
        detectedTeaBonus: scaledTeaLevelBonus,
        communityBuffLevel: communityBuffLevel,
        communitySpeedBonus: communitySpeedBonus,
        houseRareFindBonus: houseRareFindBonus,
        achievementRareFindBonus: achievementRareFindBonus,
        teaSpeedBonus: scaledTeaSpeedBonus,
        teaWisdomBonus: teaWisdomBonus,
        houseWisdomBonus: houseWisdomBonus,
        communityWisdomLevel: communityWisdomLevel,
        communityWisdomBonus: communityWisdomBonus,
        achievementWisdomBonus: achievementWisdomBonus,
        otherSpeedBonus: live.speed,
        otherRareFindBonus: live.rareFind,
        personalSpeedBonus: live.personalSpeed,
        otherWisdomBonus: live.wisdom,
        equipmentSpeedBonus: equipmentSpeedBonus,
        houseSpeedBonus: houseSpeedBonus,
        equipmentSuccessBonus: equipmentSuccessBonus,
        houseSuccessBonus: houseSuccessBonus,
        achievementSuccessBonus: achievementSuccessBonus,
        slotBreakdown: slotBreakdown,
        // This is the manual panel's answer, and it says so even when no field was edited.
        // Individual untouched fields are still filled in from detection — that is what keeps a
        // never-opened panel from quoting a stranger — but the bench as a whole is the one the
        // player told it about, not the one it found. Two surfaces used to print "Yours" for
        // two different benches because this said 'auto' whenever the override list was empty.
        paramsSource: useShippedDefaults ? 'pro' : 'manual',
        // What the Pro kit is made of, for the surfaces that name it
        ...(useShippedDefaults && { proBench: { custom: proUsesSettings, talismans: talismans.tag ?? null } }),
        manualOverrides,
    };
}

/**
 * Calculate enhancing bonuses from a single gear slot
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level (0-20)
 * @param {Object} itemDetailMap - Item details map
 * @returns {Object} { success, speed, rareFind, experience, drinkConc }
 */
function getGearSlotBonus(itemHrid, enhancementLevel, itemDetailMap) {
    const itemDetails = itemDetailMap[itemHrid];
    if (!itemDetails) return { success: 0, speed: 0, rareFind: 0, experience: 0, skillExperience: 0, drinkConc: 0 };

    const multiplier = getEnhancementMultiplier(itemDetails, enhancementLevel);
    const stats = itemDetails.equipmentDetail?.noncombatStats || {};

    return {
        success: (stats.enhancingSuccess || 0) * 100 * multiplier,
        speed: ((stats.enhancingSpeed || 0) + (stats.skillingSpeed || 0)) * 100 * multiplier,
        rareFind: ((stats.enhancingRareFind || 0) + (stats.skillingRareFind || 0)) * 100 * multiplier,
        experience: ((stats.enhancingExperience || 0) + (stats.skillingExperience || 0)) * 100 * multiplier,
        skillExperience: (stats.enhancingExperience || 0) * 100 * multiplier,
        drinkConc: (stats.drinkConcentration || 0) * 100 * multiplier,
    };
}

const NO_TALISMANS = Object.freeze({
    speed: 0,
    rareFind: 0,
    experience: 0,
    skillExperience: 0,
    conservation: 0,
    epiphany: 0,
});

/**
 * What the character's own talisman lines give an enhance, read off the given gear (a queued row's loadout), else
 * off the gear resolveActionContext picks: the running enhance's own loadout (the worn kit for No Loadout), else
 * the skill's default loadout.
 * @param {{equipment: Map}|null} [actionContext=null] - The gear to read the lines off
 * @returns {{speed: number, rareFind: number, experience: number, skillExperience: number, conservation: number,
 *   epiphany: number}} The gear-like lines in percent, as {@link getGearSlotBonus} gives them; the Specials' chances as
 *   decimals. All 0 with no talisman line
 */
function ownEnhancingTalismans(actionContext = null) {
    try {
        const { equipment } = actionContext ?? resolveActionContext('/action_types/enhancing');
        return enhancingTalismanShare((...names) => talismanStat(equipment, ...names));
    } catch {
        return NO_TALISMANS;
    }
}

/**
 * Talisman line totals as the bench reads them.
 * @param {Function} stat - Sum of the named stats, as decimals
 * @returns {{speed: number, rareFind: number, experience: number, skillExperience: number, conservation: number,
 *   epiphany: number}} The gear-like lines in percent; the Specials' chances as decimals
 */
function enhancingTalismanShare(stat) {
    return {
        speed: stat('enhancingSpeed', 'skillingSpeed') * 100,
        rareFind: stat('enhancingRareFind', 'skillingRareFind') * 100,
        experience: stat('enhancingExperience', 'skillingExperience') * 100,
        skillExperience: stat('enhancingExperience') * 100,
        conservation: stat(SKILLING_SPECIAL_STATS.conservation),
        epiphany: stat(SKILLING_SPECIAL_STATS.epiphany),
    };
}

const PRO_TALISMAN_COUNT = 3;
const PRO_TALISMAN_GRADE = 3;
const PRO_TALISMAN_LINES = ['enhancing_speed', 'skilling_speed', 'enhancing_experience', 'skilling_rare_find'].map(
    (name) => `/talisman_modifiers/${name}`
);
const CONSERVATION_LINE = '/talisman_modifiers/conservation';

/**
 * The talismans the Pro kit wears when its tick is on: three, four different lines each, all G3, at the values the
 * game data gives and with no Talisman Belt bonus. With Conservation, one talisman carries it in place of rare find:
 * a second copy of a Special line adds nothing, so more would only cost lines.
 * @returns {Object} Like {@link ownEnhancingTalismans}, plus `tag` ('standard' | 'conservation') when it adds anything
 */
function proKitTalismans() {
    if (config.getSettingValue('enhanceSim_proTalismans', false) !== true) return NO_TALISMANS;
    const modifierMap = dataManager.getInitClientData()?.talismanModifierDetailMap;
    if (!hasTalismanData(modifierMap)) return NO_TALISMANS;

    const conserve =
        config.getSettingValue('enhanceSim_proConservation', false) === true && Boolean(modifierMap[CONSERVATION_LINE]);
    const totals = {};
    const accumulator = createLineAccumulator();
    for (let slot = 0; slot < PRO_TALISMAN_COUNT; slot++) {
        const lines =
            conserve && slot === 0 ? [...PRO_TALISMAN_LINES.slice(0, -1), CONSERVATION_LINE] : PRO_TALISMAN_LINES;
        for (const hrid of lines) {
            const scaled = scaleTalismanModifier({ hrid, grade: PRO_TALISMAN_GRADE }, modifierMap, 0);
            if (!scaled) continue;
            const names = (scaled.detail.keys || []).map(talismanStatName);
            accumulator.add(totals, names, scaled.value, isSpecialModifierDetail(scaled.detail), hrid);
        }
    }
    accumulator.finish();
    if (Object.keys(totals).length === 0) return NO_TALISMANS;
    const share = enhancingTalismanShare((...names) => names.reduce((sum, name) => sum + (totals[name] || 0), 0));
    return { ...share, tag: share.conservation > 0 ? 'conservation' : 'standard' };
}
