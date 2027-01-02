/**
 * Combat Simulator Adapter
 * Bridges Toolasha's live data to the combat sim engine.
 *
 * Extracts game data maps, builds player DTOs, and provides
 * combat zone metadata for the simulation UI.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot, expectedValueCalculator } from '../../utils/bundle-bridge.js';
import bundledExpectedValueCalculator from '../market/expected-value-calculator.js';
import { DUNGEON_CHEST_ENTRY_KEYS, DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { zonesDroppingItem } from '../../utils/drop-sources.js';
import { partyLevelGaps } from '../../utils/dungeon-level-gap.js';
import { chestsPerCompletion, isRefinementChest } from '../../utils/dungeon-chest-luck.js';
import { scaledDropRate } from '../../utils/combat-drop-model.js';
import { combatLevel } from '../../utils/combat-level.js';
import { runningCombatAction } from '../../utils/combat-actions.js';
import { sharedProfileStatus } from '../../utils/shared-profile-status.js';
import { COMBAT_SCROLL_BUFF_TYPES } from '../../utils/combat-scroll-buffs.js';
import {
    MANUAL_ACHIEVEMENT_COMBAT_BUFFS,
    activeAchievementBuffTypes,
    manualAchievementCombatBuffs,
    deriveAchievementCombatBuffs,
} from '../../utils/achievement-combat-buffs.js';
import { MARKET_TAX, COWBELL_BAG_HRID, COWBELL_BAG_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { getItemPrice, getItemPriceInfo } from '../../utils/market-data.js';
import { getKeyCostInfo } from '../../utils/key-cost.js';
import { getLoadout, VIEW_LOADOUT_CONTEXT } from '../../utils/view-loadout.js';
import {
    resolveLoadoutTalismans,
    sharedSlottedTalismans,
    slottedCombatTalismansForSim,
    talismanIdsAfterLoadout,
    toSimTalismans,
} from '../../utils/talisman-bonuses.js';
import { overlayLoadoutOnWorn } from '../../utils/loadout-equipment.js';
import { resolveBeltHrid } from '../../utils/talisman-belt-aliases.js';
import { hasPatchGameData } from '../../utils/patch-gate.js';
import { hasTalismanData } from '../../utils/patch-markers.js';
import { maxEnhancementLevel, maxHouseRoomLevel, maxLevel } from '../../utils/game-maximums.js';
import { COMBAT_TALISMAN_TYPE, talismanLimits } from '../../utils/talisman-line-sets.js';
import { clampGrade } from './sim-talisman-edit.js';
import { readShykaiLabyrinth } from './lab-token-buffs.js';

/**
 * The combat scrolls the player currently has active.
 *
 * Scroll buffs arrive on `dataManager.personalActionTypeBuffsMap`, keyed by
 * action type, same shape as the guild/achievement action-type buff maps. We keep
 * only the combat scroll types, so the editor starts checked exactly where the
 * player really stands.
 * @returns {string[]} Active combat scroll buff-type hrids
 */
function readActiveCombatScrolls() {
    const active = dataManager.personalActionTypeBuffsMap?.['/action_types/combat'];
    if (!Array.isArray(active)) return [];
    const present = new Set(active.map((entry) => entry?.typeHrid));
    return COMBAT_SCROLL_BUFF_TYPES.filter((typeHrid) => present.has(typeHrid));
}

/**
 * Extract all required game data maps from initClientData for the sim engine.
 *
 * Reads the live data unless handed other data: the Combat Sim passes its test-server rules overlay
 * (test-rules.js) here, explicitly, per run. Never a module-level switch: the Lab, guild trial and labyrinth sims
 * share this module and must keep reading live data while a Combat Sim run is on test rules.
 *
 * @param {Object|null} [clientData] - initClientData to read; the live data when left out
 * @returns {Object|null} Plain object with all 13 game data maps, or null if data unavailable
 */
export function buildGameDataPayload(clientData = dataManager.getInitClientData()) {
    if (!clientData) {
        console.error('[CombatSimAdapter] No initClientData available');
        return null;
    }

    return {
        itemDetailMap: clientData.itemDetailMap,
        actionDetailMap: clientData.actionDetailMap,
        abilityDetailMap: clientData.abilityDetailMap,
        combatMonsterDetailMap: clientData.combatMonsterDetailMap,
        combatStyleDetailMap: clientData.combatStyleDetailMap,
        damageTypeDetailMap: clientData.damageTypeDetailMap,
        houseRoomDetailMap: clientData.houseRoomDetailMap,
        combatTriggerDependencyDetailMap: clientData.combatTriggerDependencyDetailMap,
        combatTriggerConditionDetailMap: clientData.combatTriggerConditionDetailMap,
        combatTriggerComparatorDetailMap: clientData.combatTriggerComparatorDetailMap,
        enhancementLevelTotalBonusMultiplierTable: clientData.enhancementLevelTotalBonusMultiplierTable,
        abilitySlotsLevelRequirementList: clientData.abilitySlotsLevelRequirementList,
        openableLootDropMap: clientData.openableLootDropMap,
        labyrinthCrateDetailMap: clientData.labyrinthCrateDetailMap,
        levelExperienceTable: clientData.levelExperienceTable,
        talismanModifierDetailMap: clientData.talismanModifierDetailMap,
        talismanInfo: clientData.talismanInfo,
        // The engine runs in a worker, so it takes these answers from here. Both are read off the game data:
        // whether it carries talismans, and whether it carries the Constellation Temple, which marks the data of
        // the 2026-12-04 combat patch (tier stamina and experience, monsters' first ability use)
        talismansEnabled: hasTalismanData(clientData.talismanModifierDetailMap),
        dragonPlanetRules: hasPatchGameData(clientData),
        // Present only on the Combat Sim's test-server rules overlay: what results, stamps and cache keys read to
        // tell a preview from live figures. Absent (not false) on live data, so a live payload is unchanged.
        ...(clientData.testRulesPreview ? { testRulesPreview: clientData.testRulesPreview } : {}),
    };
}

/**
 * Guild shrine buffs — the levels a character buys with guild credits and tokens.
 *
 * The server sends the *resolved* buffs it grants (`guildActionTypeBuffsMap`),
 * not the levels behind them, so asking "what would one more level do" means
 * rebuilding the buff object by hand. `guildBuffDetailMap` carries everything
 * needed: the buff's level-1 value and its per-level bonus, in exactly the shape
 * `Buff` reads (`value = base + (level − 1) × levelBonus`).
 *
 * This lives here rather than in the game-data payload because the synthesis
 * happens on the main thread — a worker is handed the finished buff array and
 * never needs the level table.
 * @returns {Object} guildBuffDetailMap, or an empty object before data loads
 */
export function getGuildBuffDetailMap() {
    return dataManager.getInitClientData()?.guildBuffDetailMap || {};
}

/**
 * Highest level a shrine buff can be bought to, read from its own cost table.
 * @param {Object} detail - Entry from guildBuffDetailMap
 * @returns {number} Max level (0 when the entry carries no costs)
 */
export function guildBuffMaxLevel(detail) {
    const levels = Object.keys(detail?.levelCosts || {})
        .map(Number)
        .filter((level) => Number.isFinite(level));
    return levels.length > 0 ? Math.max(...levels) : 0;
}

/**
 * The buff objects a shrine buff grants at a given level.
 *
 * Boosts are resolved here rather than left as base + bonus, because the combat
 * engine adds `flatBoost`/`ratioBoost` straight into its permanent buffs without
 * consulting a level. The level-bonus fields are zeroed for the same reason: a
 * reader that *does* apply them (Buff, at level 1) must not double-count.
 *
 * @param {Object} detail - Entry from guildBuffDetailMap
 * @param {number} level - Purchased level (0 or less grants nothing)
 * @returns {Array<Object>} Buff objects in the shape the server sends
 */
export function synthesizeGuildBuffs(detail, level) {
    if (!detail || !(level > 0)) return [];
    return (detail.buffs || []).map((buff) => ({
        uniqueHrid:
            buff.uniqueHrid ||
            `/buff_uniques/${String(detail.hrid || '')
                .split('/')
                .pop()}`,
        typeHrid: buff.typeHrid,
        ratioBoost: (buff.ratioBoost || 0) + (level - 1) * (buff.ratioBoostLevelBonus || 0),
        ratioBoostLevelBonus: 0,
        flatBoost: (buff.flatBoost || 0) + (level - 1) * (buff.flatBoostLevelBonus || 0),
        flatBoostLevelBonus: 0,
        startTime: '0001-01-01T00:00:00Z',
        duration: 0,
    }));
}

/**
 * The same buff list with one shrine buff moved to a different level.
 *
 * Entries are matched by buff type rather than by unique hrid: the five combat
 * shrines grant disjoint buff types, and the level a shrine sits at is the only
 * thing that changes about its contribution. A shrine currently at 0 contributes
 * nothing to match, so this also covers buying the first level.
 *
 * @param {Array<Object>} buffs - Current buff array (not mutated)
 * @param {Object} detail - Entry from guildBuffDetailMap
 * @param {number} level - Level to put that shrine buff at
 * @returns {Array<Object>} New buff array
 */
export function applyGuildBuffLevel(buffs, detail, level) {
    const replaced = new Set((detail?.buffs || []).map((buff) => buff.typeHrid));
    const kept = (Array.isArray(buffs) ? buffs : []).filter((buff) => !replaced.has(buff?.typeHrid));
    return [...kept, ...synthesizeGuildBuffs(detail, level)];
}

/**
 * The character's purchased level in every guild shrine buff.
 * @returns {Object} buffHrid → level (0 for anything unpurchased)
 */
export function readGuildShrineLevels() {
    const levels = {};
    for (const buffHrid of Object.keys(getGuildBuffDetailMap())) {
        levels[buffHrid] = dataManager.getCharacterGuildBuffLevel?.(buffHrid) || 0;
    }
    return levels;
}

/**
 * The guild's own built level in every shrine — the ceiling a member may buy to.
 *
 * Not the same number as `readGuildShrineLevels`: that is what *this character*
 * has purchased, this is what the *guild* has built, and a member can only buy
 * up to the latter. Shown side by side so "Force 3 / 9" reads as "you own 3 of
 * the 9 the guild has paid for".
 *
 * A shrine the guild has not built caps at 0, which is real information. A
 * shrine map that never arrived is not: every entry reads `null` so callers
 * show the purchased level alone rather than inventing a ceiling of zero for a
 * guild nobody has heard from. That all-zero test is the same one
 * `generateGuildShrineCandidates` makes before it caps anything.
 *
 * @returns {Object} buffHrid → guild building level, or null when unknown
 */
export function readGuildShrineCaps() {
    const detailMap = getGuildBuffDetailMap();
    const buildingLevel = (shrineHrid) =>
        Math.max(0, Math.floor(Number(dataManager.getGuildBuildingLevel?.(shrineHrid)) || 0));
    const known = Object.values(detailMap).some((detail) => buildingLevel(detail?.shrineHrid) > 0);
    const caps = {};
    for (const [buffHrid, detail] of Object.entries(detailMap)) {
        caps[buffHrid] = known ? buildingLevel(detail?.shrineHrid) : null;
    }
    return caps;
}

/**
 * The same levels, with how old the reading is.
 *
 * Shrine levels ride on guild traffic that may never arrive in a session, so
 * data-manager falls back to the last reading it persisted. That is worth
 * having and worth labelling: `hydrated` says the numbers came from storage
 * rather than this session, and `capturedAt` is when they were true.
 *
 * @returns {{levels: Object, capturedAt: (number|null), hydrated: boolean}} Levels and their provenance
 */
export function readGuildShrineSnapshot() {
    return {
        levels: readGuildShrineLevels(),
        capturedAt: dataManager.getGuildShrineCapturedAt?.() ?? null,
        hydrated: dataManager.isGuildShrineHydrated?.() ?? false,
    };
}

/**
 * Turn a shared profile's `guildBuffLevelMap` (buffHrid → level) into the two DTO
 * fields the sim needs: the level map the editor renders, and the synthesized
 * combat buff array the engine applies.
 *
 * The server pre-computes `guildCombatBuffs` for your own character, but a shared
 * profile carries only the levels, so the combat halves are synthesized here the
 * same way the upgrade advisor does when it explores a level. Skilling shrines
 * are kept in the level map (so the editor shows them) but not synthesized — a
 * combat sim has no use for them.
 *
 * @param {Object} levelMap - buffHrid → level (a bare number, as the profile sends)
 * @returns {{guildShrineLevels: Object, guildCombatBuffs: Array<Object>}}
 */
export function buildGuildBuffsFromLevels(levelMap) {
    const guildShrineLevels = {};
    let guildCombatBuffs = [];
    if (!levelMap || typeof levelMap !== 'object') {
        return { guildShrineLevels, guildCombatBuffs };
    }

    const detailMap = getGuildBuffDetailMap();
    for (const [buffHrid, rawLevel] of Object.entries(levelMap)) {
        const level = Math.max(0, Math.floor(Number(rawLevel) || 0));
        guildShrineLevels[buffHrid] = level;
        const detail = detailMap[buffHrid];
        if (detail?.isCombat && level > 0) {
            guildCombatBuffs = [...guildCombatBuffs, ...synthesizeGuildBuffs(detail, level)];
        }
    }
    return { guildShrineLevels, guildCombatBuffs };
}

/**
 * Build a player DTO from the current character data.
 * Outputs the format expected by Player.createFromDTO():
 *   { staminaLevel, ..., equipment: { '/equipment_types/head': {hrid, enhancementLevel}, ... },
 *     food: [{hrid, triggers}], drinks: [{hrid, triggers}],
 *     abilities: [{hrid, level, triggers}], houseRooms: {'/house_rooms/x': level},
 *     hrid: 'player1', debuffOnLevelGap: 0, taskMonsterHrids: ['/monsters/fly'] }
 * @returns {Object|null} Player DTO in sim engine format, or null if data unavailable
 */
export function buildPlayerDTO() {
    const characterData = dataManager.characterData;
    const clientData = dataManager.getInitClientData();

    if (!characterData) {
        console.error('[CombatSimAdapter] No character data available');
        return null;
    }

    // Without the item sheet, `itemDetailMap` falls back to {} below and every
    // equipped piece is dropped for want of a definition — the DTO builds
    // cleanly and describes a naked character. That is worse than no DTO: the
    // callers all handle null, and none of them can spot a silently unequipped
    // player. Same answer the missing-character-data guard gives.
    if (!clientData) {
        console.error('[CombatSimAdapter] No initClientData available');
        return null;
    }

    const dto = {
        staminaLevel: 1,
        intelligenceLevel: 1,
        attackLevel: 1,
        meleeLevel: 1,
        defenseLevel: 1,
        rangedLevel: 1,
        magicLevel: 1,
        woodcuttingLevel: 1,
        foragingLevel: 1,
        milkingLevel: 1,
        cookingLevel: 1,
        brewingLevel: 1,
        cheesesmithingLevel: 1,
        craftingLevel: 1,
        tailoringLevel: 1,
        alchemyLevel: 1,
        enhancingLevel: 1,
        hrid: 'player1',
        debuffOnLevelGap: 0,
        equipment: {},
        food: [],
        drinks: [],
        abilities: [],
        houseRooms: {},
        tokenUpgrades: { speed: 0, efficiency: 0, success: 0, doubleProgress: 0, experience: 0 },
        communityBuffLevels: { productionEfficiency: 0, enhancingSpeed: 0, gatheringQuantity: 0, experience: 0 },
        guildCombatBuffs: [],
        achievementCombatBuffs: [],
        achievementBuffsOff: [],
        guildShrineLevels: {},
        scrollBuffs: [],
        mooPass: false,
    };

    // Levels as they are NOW, not as they were at login. `skills_updated`
    // refreshes `dataManager.characterSkills` but never writes back into
    // `characterData.characterSkills`, so reading the login snapshot simulated
    // every level-up away until the page was reloaded.
    for (const skill of dataManager.getSkills?.() ?? characterData.characterSkills ?? []) {
        const skillName = skill.skillHrid.split('/').pop();
        const key = skillName + 'Level';
        if (dto[key] !== undefined) {
            dto[key] = skill.level;
        }
    }

    // Extract labyrinth token upgrades
    const info = characterData.characterInfo;
    if (info) {
        dto.tokenUpgrades = {
            speed: Math.max(0, Math.floor(Number(info.labyrinthSkillActionSpeedLevel) || 0)),
            efficiency: Math.max(0, Math.floor(Number(info.labyrinthSkillingEfficiencyLevel) || 0)),
            success: Math.max(0, Math.floor(Number(info.labyrinthSkillingSuccessLevel) || 0)),
            doubleProgress: Math.max(0, Math.floor(Number(info.labyrinthSkillingDoubleProgressLevel) || 0)),
            experience: Math.max(0, Math.floor(Number(info.labyrinthExperienceLevel) || 0)),
        };
    }

    // Extract community buff levels
    dto.communityBuffLevels = {
        productionEfficiency: dataManager.getCommunityBuffLevel('/community_buff_types/production_efficiency') || 0,
        enhancingSpeed: dataManager.getCommunityBuffLevel('/community_buff_types/enhancing_speed') || 0,
        gatheringQuantity: dataManager.getCommunityBuffLevel('/community_buff_types/gathering_quantity') || 0,
        experience: dataManager.getCommunityBuffLevel('/community_buff_types/experience') || 0,
    };

    // Extract guild combat buffs (pre-computed server-side per action type)
    dto.guildCombatBuffs = characterData.guildActionTypeBuffsMap?.['/action_types/combat'] || [];

    // The levels behind those buffs, which the buff array itself does not carry.
    // Editing one re-synthesizes its entries in guildCombatBuffs; the rest of the
    // array stays exactly as the server sent it.
    dto.guildShrineLevels = readGuildShrineLevels();

    // Achievement buffs arrive the same shape and from the same kind of source —
    // completed achievement tiers, pre-computed per action type. They were being
    // read for every skilling calculation and dropped on the floor for combat.
    const achievementCombatBuffs = dataManager.getAchievementBuffs('/action_types/combat');
    dto.achievementCombatBuffs = Array.isArray(achievementCombatBuffs) ? achievementCombatBuffs : [];

    // Labyrinth scrolls the player is carrying — only the two that touch combat
    // (wisdom, rare find). The editor's Scrolls section starts from this.
    dto.scrollBuffs = readActiveCombatScrolls();

    // Moo Pass is this character's own subscription, so it rides on this DTO
    // and `buildPlayerExtraBuffs` grants its wisdom to this player alone. A
    // party member's Moo Pass is not visible to us; their DTOs carry false.
    const mooPassBuffs = dataManager.getMooPassBuffs?.();
    dto.mooPass = Array.isArray(mooPassBuffs) && mooPassBuffs.length > 0;

    // Extract equipped items → keyed by equipment type
    // Prefer the always-current characterEquipment Map (updated on every items_updated WS message)
    // over characterItems array which can lose enhancementLevel when items are swapped mid-session.
    const itemDetailMap = clientData?.itemDetailMap || {};
    const equipmentMap = dataManager.characterEquipment;

    if (equipmentMap && equipmentMap.size > 0) {
        for (const [, item] of equipmentMap) {
            const itemDetail = itemDetailMap[item.itemHrid];
            if (!itemDetail?.equipmentDetail?.type) continue;
            dto.equipment[itemDetail.equipmentDetail.type] = {
                hrid: item.itemHrid,
                enhancementLevel: item.enhancementLevel || 0,
            };
        }
    } else if (Array.isArray(characterData.characterItems)) {
        // Fallback: array format (Map not yet populated)
        for (const item of characterData.characterItems) {
            if (!item.itemLocationHrid || item.itemLocationHrid.includes('/item_locations/inventory')) continue;
            const itemDetail = itemDetailMap[item.itemHrid];
            if (!itemDetail?.equipmentDetail?.type) continue;
            dto.equipment[itemDetail.equipmentDetail.type] = {
                hrid: item.itemHrid,
                enhancementLevel: item.enhancementLevel || 0,
            };
        }
    } else if (characterData.characterEquipment) {
        for (const key in characterData.characterEquipment) {
            const item = characterData.characterEquipment[key];
            const itemDetail = itemDetailMap[item.itemHrid];
            if (!itemDetail?.equipmentDetail?.type) continue;
            dto.equipment[itemDetail.equipmentDetail.type] = {
                hrid: item.itemHrid,
                enhancementLevel: item.enhancementLevel || 0,
            };
        }
    }

    // The slotted talismans' noncombat share (empty without a belt): not in the
    // equipment entries above, so the skilling tiles read it from here
    // Unscaled (slot and lines): the editor can change the belt, so the scaling is done where it is used
    const slotted = dataManager.getSlottedTalismans?.() || [];
    if (slotted.length > 0) dto.talismans = toSimTalismans(slotted);

    // Build trigger map (ability + consumable triggers combined)
    const triggerMap = {
        ...(characterData.abilityCombatTriggersMap || {}),
        ...(characterData.consumableCombatTriggersMap || {}),
    };

    /**
     * Convert raw trigger data to DTOs for Trigger.createFromDTO.
     * @param {string} hrid - Ability or consumable HRID
     * @returns {Array<Object>} Trigger DTOs
     */
    const buildTriggerDTOs = (hrid) => {
        const rawTriggers = triggerMap[hrid];
        if (!Array.isArray(rawTriggers)) return null;

        return rawTriggers.map((t) => ({
            dependencyHrid: t.dependencyHrid,
            conditionHrid: t.conditionHrid,
            comparatorHrid: t.comparatorHrid,
            value: t.value || 0,
        }));
    };

    // Extract food slots → array of { hrid, triggers }
    const foodSlots = characterData.actionTypeFoodSlotsMap?.['/action_types/combat'] || [];
    for (let i = 0; i < 3; i++) {
        const item = foodSlots[i];
        if (item?.itemHrid) {
            dto.food.push({ hrid: item.itemHrid, triggers: buildTriggerDTOs(item.itemHrid) });
        } else {
            dto.food.push(null);
        }
    }

    // Extract drink slots → array of { hrid, triggers }
    const drinkSlots = characterData.actionTypeDrinkSlotsMap?.['/action_types/combat'] || [];
    for (let i = 0; i < 3; i++) {
        const item = drinkSlots[i];
        if (item?.itemHrid) {
            dto.drinks.push({ hrid: item.itemHrid, triggers: buildTriggerDTOs(item.itemHrid) });
        } else {
            dto.drinks.push(null);
        }
    }

    // Extract equipped abilities → array of { hrid, level, triggers }
    //
    // Through the data-manager getter, not off characterData directly: that is
    // the view every ability message is applied to, and reading the raw field
    // is what left the sim simulating a login-time kit after the labyrinth had
    // swapped loadouts underneath it.
    const equippedAbilities = dataManager.getEquippedAbilities?.() || characterData.combatUnit?.combatAbilities || [];
    // Slot 0 = special ability, slots 1-4 = normal abilities
    for (let i = 0; i < 5; i++) {
        dto.abilities.push(null);
    }

    let normalAbilityIndex = 1;
    for (const ability of equippedAbilities) {
        if (!ability?.abilityHrid) continue;

        const isSpecial = clientData?.abilityDetailMap?.[ability.abilityHrid]?.isSpecialAbility || false;
        const abilityDTO = {
            hrid: ability.abilityHrid,
            level: ability.level || 1,
            triggers: buildTriggerDTOs(ability.abilityHrid),
        };

        if (isSpecial) {
            dto.abilities[0] = abilityDTO;
        } else if (normalAbilityIndex < 5) {
            dto.abilities[normalAbilityIndex++] = abilityDTO;
        }
    }

    // Extract house room levels
    for (const house of Object.values(characterData.characterHouseRoomMap || {})) {
        dto.houseRooms[house.houseRoomHrid] = house.level;
    }

    // The monsters this character's own combat tasks name. `taskDamage` pays
    // only against those, so the engine needs them as data: the sim runs in a
    // worker and cannot ask the game. Only ever this character's — a party
    // member's DTO is built elsewhere and carries none, because their task
    // board is not something we can see and their tasks are not ours.
    dto.taskMonsterHrids = dataManager.getActiveTaskMonsterHrids?.() || [];
    // ...and how many kills each of those tasks still wants, so a run long
    // enough to finish one stops paying its bonus at the right kill rather
    // than for the whole run.
    dto.taskMonsterRemaining = dataManager.getActiveTaskMonsterRemaining?.() || {};

    return dto;
}

/**
 * Build a player DTO from profile_shared data for the combat sim UI.
 * @param {Object} profileData - Profile data from profile_shared (with .profile and .characterID)
 * @returns {Object|null} Player DTO in sim engine format, or null if unavailable
 */
export function buildPlayerDTOFromProfile(profileData) {
    if (!profileData?.profile) return null;
    const clientData = dataManager.getInitClientData();
    if (!clientData) return null;
    return buildPartyMemberDTO(profileData, clientData, null);
}

/**
 * Build a player DTO from a loadout the game shared (View Loadout), for opening
 * one player in the sim.
 *
 * The loadout has the gear, abilities, consumables and triggers; skill levels,
 * house rooms and buffs come from that player's newest shared profile across
 * the general cache and supplied session captures (matched by character id,
 * with name fallback only when the loadout has no id). Without one the
 * levels are left at 1 and `levelsFrom` is null, for the caller to say so.
 *
 * @param {Object} entry - A capture from `view-loadout.js` (`getLoadout`)
 * @param {Array<Object>} additionalProfiles - Optional session-only profile captures
 * @param {Object} options - Set onlyProvidedProfiles for a dated capture import, excluding newer cached profiles
 * @returns {Promise<{dto: Object, levelsFrom: 'profile'|null, profileCapturedAt: number|null}|null>}
 *   Null when there is no loadout to use or game data is not loaded
 */
export async function buildPlayerDTOFromLoadout(entry, additionalProfiles = [], { onlyProvidedProfiles = false } = {}) {
    if (!entry?.loadout || entry.hasLoadout === false) return null;
    const clientData = dataManager.getInitClientData();
    if (!clientData) return null;

    let profileList = [];
    if (!onlyProvidedProfiles) {
        try {
            profileList = (await storage.getJSON('profile_list', 'combatExport', null)) || [];
        } catch (error) {
            console.error('[CombatSimAdapter] Failed to load profile list:', error);
        }
    }
    if (!Array.isArray(profileList)) profileList = [];

    const id = entry.characterId == null ? null : String(entry.characterId);
    const name = String(entry.name || '').toLowerCase();
    const profiles = [...profileList, ...(Array.isArray(additionalProfiles) ? additionalProfiles : [])];
    const matches = id
        ? profiles.filter((p) => String(p?.characterID) === id)
        : profiles.filter((p) => name && String(p?.characterName || '').toLowerCase() === name);
    const profile = matches.reduce((newest, candidate) => {
        if (!candidate?.profile) return newest;
        const timestamp = Number.isFinite(candidate.timestamp) ? candidate.timestamp : 0;
        const newestTimestamp = Number.isFinite(newest?.timestamp) ? newest.timestamp : 0;
        return !newest || timestamp >= newestTimestamp ? candidate : newest;
    }, null);

    const dto = buildPartyMemberDTO(profile?.profile ? profile : { profile: {} }, clientData, null);
    applySharedLoadoutToDTO(dto, entry.loadout, clientData);
    // With no profile at all `levelsFrom` already says that every level is unknown
    if (profile?.profile) {
        const levels = {};
        for (const skill of profile.profile.characterSkills || []) {
            levels[`${skill?.skillHrid?.split('/').pop()}Level`] = skill?.level;
        }
        Object.assign(dto, unknownCombatLevels(levels));
    }
    return {
        dto,
        levelsFrom: profile?.profile ? 'profile' : null,
        profileCapturedAt: profile?.profile && typeof profile.timestamp === 'number' ? profile.timestamp : null,
    };
}

/**
 * Resolve an export's guild shrine levels into the DTO's guild fields. Szerra's fork keys them by the tail of the
 * shrine hrid (`guildCombatBuffLevels`: force, tempo, ...), Shykai's own export by guild-buff hrid
 * (`guildBuffs`); the short-key block wins when both are present.
 * @param {Object|undefined} shortKeyLevels - `guildCombatBuffLevels`
 * @param {Object|undefined} [buffHridLevels] - `guildBuffs`
 * @returns {{guildShrineLevels: Object, guildCombatBuffs: Array}}
 */
export function guildBuffsFromExportLevels(shortKeyLevels, buffHridLevels) {
    const detailMap = getGuildBuffDetailMap();
    const levelMap = {};
    for (const [buffHrid, detail] of Object.entries(detailMap)) {
        if (!detail?.isCombat || !detail.shrineHrid) continue;
        const level = shortKeyLevels ? shortKeyLevels[detail.shrineHrid.split('/').pop()] : buffHridLevels?.[buffHrid];
        if (Number.isFinite(level) && level > 0) levelMap[buffHrid] = level;
    }
    return buildGuildBuffsFromLevels(levelMap);
}

/**
 * Parse a Shykai-format export string into player DTOs.
 * Accepts the multi-slot format: {"1": "{...}", "2": "{...}", ...}
 * Each slot is a stringified player object with player/food/drinks/abilities/triggerMap/houseRooms.
 * @param {string} jsonString - The pasted export string
 * @returns {{ players: Array<Object>, names: Array<string>,
 *   skipped: Array<{slot: number, itemHrid: string, itemName: string, itemLocationHrid: string|null}>,
 *   notes: Array<{slot: number, text: string}> }|null}
 *   Parsed DTOs, any equipment that could not be placed, and a note per player for values clamped or lists cut,
 *   or null on error
 */
export function parseShykaiImport(jsonString, clientData = dataManager.getInitClientData()) {
    // A pasted or hand-edited build can hold a null where a record belongs; that refuses the paste (the caller's
    // "Invalid format" line) instead of throwing out of the click handler with nothing on screen
    try {
        return decodeShykaiImport(jsonString, clientData);
    } catch (error) {
        console.warn('[CombatSimAdapter] Shykai import refused:', error);
        return null;
    }
}

/** The combat levels a player DTO carries */
const COMBAT_LEVEL_KEYS = [
    'staminaLevel',
    'intelligenceLevel',
    'attackLevel',
    'meleeLevel',
    'defenseLevel',
    'rangedLevel',
    'magicLevel',
];

/**
 * The combat levels a pasted build or a captured profile does not state, which the DTO fills with 1 because the simulation needs a number.
 * @param {Object} p - The raw player
 * @returns {{unknownLevels: string[]}|{}} The keys left unknown, nothing when every level is known
 */
function unknownCombatLevels(p) {
    const unknown = COMBAT_LEVEL_KEYS.filter(
        (key) => !(Number(p?.[key]) > 0) || (key === 'intelligenceLevel' && p?.intelligenceUnknown === true)
    );
    return unknown.length ? { unknownLevels: unknown } : {};
}

/**
 * A whole number inside [min, max]; anything that is not a number reads as `min`.
 * @param {*} value - Raw value from a pasted build
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampWhole(value, min, max) {
    const whole = Math.floor(Number(value));
    if (!Number.isFinite(whole)) return min;
    return Math.min(max, Math.max(min, whole));
}

/**
 * A pasted display name as text that is safe to draw: a string, no markup characters, a sensible length.
 * @param {*} raw
 * @param {number} slot - Pasted slot, for the fallback name
 * @returns {string}
 */
function importedName(raw, slot) {
    const name = (typeof raw === 'string' ? raw : '')
        .replace(/[<>&"'`]/g, '')
        .trim()
        .slice(0, 40);
    return name || `Player ${slot}`;
}

/** A belt has one to three talisman slots */
const MAX_TALISMAN_SLOT = 3;

/**
 * The talismans a pasted build lists, as a sim player carries them: combat records only, one per slot (the first),
 * slots 1..3, no line type twice on one talisman, lines the game data knows, grades whole and inside the game's
 * range, and no more lines than a talisman holds. A paste can hold anything, and the rows and the engine read
 * these without checking.
 * @param {*} list - `player.slottedTalismans` as pasted
 * @param {Object} clientData - Client data (talisman limits and modifier table)
 * @returns {Array<{slotIndex: number, modifiers: Array<{hrid: string, grade: number}>}>}
 */
function importedSimTalismans(list, clientData) {
    const limits = talismanLimits(clientData?.talismanInfo);
    const modifierDetailMap = clientData?.talismanModifierDetailMap;
    const seenSlots = new Set();
    const out = [];
    for (const talisman of slottedCombatTalismansForSim(list) || []) {
        if (talisman.slotIndex > MAX_TALISMAN_SLOT || seenSlots.has(talisman.slotIndex)) continue;
        seenSlots.add(talisman.slotIndex);
        const seenLines = new Set();
        const modifiers = [];
        for (const line of talisman.modifiers) {
            if (modifiers.length >= limits.linesPerTalisman || seenLines.has(line.hrid)) continue;
            // A line the table does not list as a combat one was renamed or removed by a patch
            if (modifierDetailMap && modifierDetailMap[line.hrid]?.talismanTypeHrid !== COMBAT_TALISMAN_TYPE) continue;
            seenLines.add(line.hrid);
            modifiers.push({ hrid: line.hrid, grade: clampGrade(line.grade, limits.maxGrade) });
        }
        out.push({ slotIndex: talisman.slotIndex, modifiers });
    }
    return toSimTalismans(out);
}

/**
 * Decode a Shykai export. Throws on a shape it cannot read; {@link parseShykaiImport} turns that into null.
 * @param {string} jsonString
 * @returns {Object|null}
 */
function decodeShykaiImport(jsonString, clientData) {
    if (!clientData) return null;
    const itemDetailMap = clientData.itemDetailMap || {};

    let parsed;
    try {
        parsed = JSON.parse(jsonString);
    } catch {
        return null;
    }

    // Detect format:
    // - Multi-slot: {"1": "{...}", "2": "{...}", ...}
    // - Single-player: {"player": {...}, "food": {...}, ...}
    let slotEntries;
    // Slots of a multi-slot paste that hold something unreadable
    const damaged = [];

    if (typeof parsed === 'object' && parsed !== null && ['1', '2', '3', '4', '5'].some((k) => parsed[k])) {
        // Multi-slot format
        slotEntries = [];
        for (let i = 1; i <= 5; i++) {
            const slotStr = parsed[String(i)];
            if (!slotStr) continue;
            try {
                const slotData = typeof slotStr === 'string' ? JSON.parse(slotStr) : slotStr;
                if (slotData && typeof slotData === 'object') slotEntries.push({ slot: i, data: slotData });
                else damaged.push(i);
            } catch {
                damaged.push(i);
            }
        }
    } else if (typeof parsed === 'object' && parsed !== null && parsed.player) {
        // Single-player format
        slotEntries = [{ slot: 1, data: parsed }];
    } else {
        return null;
    }

    // The game's own ceilings: the editor's inputs clamp to them, so a pasted 250 or -3 cannot sit above or
    // below what a player could type in
    const levelCap = maxLevel(clientData);
    const enhancementCap = maxEnhancementLevel(clientData);
    const houseCap = maxHouseRoomLevel(clientData);

    const players = [];
    const names = [];
    const labyrinthSetups = [];
    // Equipment the export named but the item sheet cannot place. Reported so the
    // editor can say so on screen rather than leaving a hole only the console knows about.
    const skipped = [];
    // What the import changed to fit the game's limits, one line per player, shown on the import result so a
    // clamped level or a cut list is not silent. Each carries the pasted slot, like `skipped`.
    const notes = [];
    for (const slot of damaged) {
        notes.push({ slot, damaged: true, text: `Slot ${slot} could not be read and was left out` });
    }

    for (const { slot, data: slotData } of slotEntries) {
        const p = slotData.player;
        if (!p) continue;

        // Skip blank/empty players (all seven combat levels at 1 and
        // nothing else carried for them) — every level, not just stamina
        // and attack, since a gearless build raised in only e.g.
        // magic/intelligence/defense (a mage with no gear yet, say) is
        // exactly the kind of build this export/import exists to carry, not
        // an empty slot to discard. Likewise a level-1 player is not blank
        // if the export still carries abilities, food/drinks, house rooms,
        // guild shrine levels, achievement buffs or scroll buffs for them —
        // a fresh character can have every one of those set up before their
        // combat levels move at all, and dropping the slot would silently
        // discard that setup on the round trip.
        const hasEquipment = Array.isArray(p.equipment) ? p.equipment.some((e) => e?.itemHrid) : false;
        const hasLevels = [
            p.staminaLevel,
            p.intelligenceLevel,
            p.attackLevel,
            p.meleeLevel,
            p.defenseLevel,
            p.rangedLevel,
            p.magicLevel,
        ].some((level) => (level || 1) > 1);
        const hasAbilities = Array.isArray(slotData.abilities) ? slotData.abilities.some((a) => a?.abilityHrid) : false;
        const hasFood = (slotData.food?.['/action_types/combat'] || []).some((slot) => slot?.itemHrid);
        const hasDrinks = (slotData.drinks?.['/action_types/combat'] || []).some((slot) => slot?.itemHrid);
        const hasHouseRooms =
            slotData.houseRooms && typeof slotData.houseRooms === 'object'
                ? Object.values(slotData.houseRooms).some((level) => level > 0)
                : false;
        const hasGuildLevels = [slotData.guildCombatBuffLevels, slotData.guildBuffs].some(
            (block) => block && typeof block === 'object' && Object.values(block).some((level) => level > 0)
        );
        const hasAchievementBuffs =
            (Array.isArray(slotData.achievementCombatBuffs) && slotData.achievementCombatBuffs.length > 0) ||
            (slotData.achievements &&
                typeof slotData.achievements === 'object' &&
                Object.values(slotData.achievements).some(Boolean));
        const hasScrollBuffs = Array.isArray(slotData.scrollBuffs) && slotData.scrollBuffs.length > 0;
        if (
            !hasEquipment &&
            !hasLevels &&
            !hasAbilities &&
            !hasFood &&
            !hasDrinks &&
            !hasHouseRooms &&
            !hasGuildLevels &&
            !hasAchievementBuffs &&
            !hasScrollBuffs
        ) {
            continue;
        }

        // Values pulled to the game's ceiling (or floor) and entries cut off a list, for this player's note
        const clamped = new Set();
        const cut = [];
        const cap = (value, min, max, label) => {
            const n = Number(value);
            if (Number.isFinite(n) && (n > max || n < 0)) clamped.add(label);
            return clampWhole(value, min, max);
        };
        const countCutEntries = (list, keep, key) =>
            Array.isArray(list) ? list.slice(keep).filter((entry) => entry?.[key]).length : 0;
        const slotName = importedName(slotData.name || p.name, slot);

        const dto = {
            staminaLevel: cap(p.staminaLevel, 1, levelCap, 'combat levels'),
            intelligenceLevel: cap(p.intelligenceLevel, 1, levelCap, 'combat levels'),
            // The simulation needs a number, so an absent level reads as 1; this says it was never known, so the
            // ability bar locks nothing on its account (see `abilitySlotUnlocks`)
            // `intelligenceUnknown` is the export's own marker for a level it could only write as 1 (see
            // `buildShykaiExportPlayer`), so a round trip keeps it unknown
            ...(Number(p.intelligenceLevel) > 0 && p.intelligenceUnknown !== true ? {} : { intelligenceUnknown: true }),
            attackLevel: cap(p.attackLevel, 1, levelCap, 'combat levels'),
            meleeLevel: cap(p.meleeLevel, 1, levelCap, 'combat levels'),
            defenseLevel: cap(p.defenseLevel, 1, levelCap, 'combat levels'),
            rangedLevel: cap(p.rangedLevel, 1, levelCap, 'combat levels'),
            magicLevel: cap(p.magicLevel, 1, levelCap, 'combat levels'),
            // Which of those 1s stand in for a level never known, so a level requirement is not held against them
            // (see `meetsLevelRequirements` in upgrade-advisor.js)
            ...unknownCombatLevels(p),
            hrid: `player${slot}`,
            debuffOnLevelGap: 0,
            equipment: {},
            food: [],
            drinks: [],
            abilities: [],
            houseRooms: {},
        };

        // Equipment: array format [{itemLocationHrid, itemHrid, enhancementLevel}]
        // (TLA-045) The export's itemLocationHrid is a raw Szerra/Shykai location (e.g.
        // /item_locations/two_hand), not Toolasha's canonical equipment slot. The engine's
        // slot-specific identity checks (weapon/pouch/charm) read canonical /equipment_types/*
        // keys, so the raw location must never be used as the final DTO key - only current item
        // metadata (the same authority the live/self path above uses) can determine canonical
        // slot ownership. An item that can't be resolved to valid equipment metadata is skipped
        // rather than guessed, so it fails closed instead of silently landing under a
        // noncanonical key.
        if (Array.isArray(p.equipment)) {
            for (const eq of p.equipment) {
                if (!eq?.itemHrid) continue;
                // A belt imported under its old hrid resolves to the one the game lists now
                const eqHrid = resolveBeltHrid(eq.itemHrid, itemDetailMap);
                const eqType = itemDetailMap[eqHrid]?.equipmentDetail?.type;
                if (eqType) {
                    dto.equipment[eqType] = {
                        hrid: eqHrid,
                        enhancementLevel: cap(eq.enhancementLevel, 0, enhancementCap, 'enhancement levels'),
                    };
                } else {
                    // Reported back to the caller as well as logged: a skipped piece is
                    // silently absent from the loadout, and a skipped main hand makes the
                    // sim fight unarmed with nothing on screen to say why.
                    skipped.push({
                        slot,
                        itemHrid: eq.itemHrid,
                        itemName: itemDetailMap[eq.itemHrid]?.name || eq.itemHrid,
                        itemLocationHrid: eq.itemLocationHrid ?? null,
                    });
                    console.warn(
                        `[CombatSimAdapter] Shykai import: could not resolve equipment slot for itemHrid ` +
                            `"${eq.itemHrid}" (itemLocationHrid "${eq.itemLocationHrid}"); skipping.`
                    );
                }
            }
        }

        // Trigger map helper
        const triggerMap = slotData.triggerMap || {};
        const buildTriggers = (hrid) => {
            const raw = triggerMap[hrid];
            if (!Array.isArray(raw)) return null;
            return raw.map((t) => ({
                dependencyHrid: t.dependencyHrid,
                conditionHrid: t.conditionHrid,
                comparatorHrid: t.comparatorHrid,
                value: t.value || 0,
            }));
        };

        // Food: three slots, as the game has; a longer pasted list is cut rather than loaded past them
        const pastedFood = slotData.food?.['/action_types/combat'];
        const foodSlots = Array.isArray(pastedFood) ? pastedFood.slice(0, 3) : [];
        const foodCut = countCutEntries(pastedFood, 3, 'itemHrid');
        if (foodCut) cut.push(`${foodCut} food`);
        for (const slot of foodSlots) {
            if (slot?.itemHrid) {
                dto.food.push({ hrid: slot.itemHrid, triggers: buildTriggers(slot.itemHrid) });
            } else {
                dto.food.push(null);
            }
        }

        // Drinks
        const pastedDrinks = slotData.drinks?.['/action_types/combat'];
        const drinkSlots = Array.isArray(pastedDrinks) ? pastedDrinks.slice(0, 3) : [];
        const drinksCut = countCutEntries(pastedDrinks, 3, 'itemHrid');
        if (drinksCut) cut.push(`${drinksCut} drink${drinksCut === 1 ? '' : 's'}`);
        for (const slot of drinkSlots) {
            if (slot?.itemHrid) {
                dto.drinks.push({ hrid: slot.itemHrid, triggers: buildTriggers(slot.itemHrid) });
            } else {
                dto.drinks.push(null);
            }
        }

        // Abilities
        const abilitySlots = Array.isArray(slotData.abilities) ? slotData.abilities.slice(0, 5) : [];
        const abilitiesCut = countCutEntries(slotData.abilities, 5, 'abilityHrid');
        if (abilitiesCut) cut.push(`${abilitiesCut} abilit${abilitiesCut === 1 ? 'y' : 'ies'}`);
        for (const slot of abilitySlots) {
            if (slot?.abilityHrid) {
                dto.abilities.push({
                    hrid: slot.abilityHrid,
                    level: cap(slot.level, 1, levelCap, 'ability levels'),
                    triggers: buildTriggers(slot.abilityHrid),
                });
            } else {
                dto.abilities.push(null);
            }
        }

        // House rooms
        if (slotData.houseRooms && typeof slotData.houseRooms === 'object') {
            for (const [roomHrid, level] of Object.entries(slotData.houseRooms)) {
                dto.houseRooms[roomHrid] = cap(level, 0, houseCap, 'house room levels');
            }
        }

        // Slotted combat talismans (`player.slottedTalismans`, the field the Shykai simulator exports and this
        // side's own export writes). Only the combat ones: the sim models no other line. Absent leaves the
        // build without any, the pessimistic side; the belt in the equipment above scales them.
        const pastedTalismans = importedSimTalismans(p.slottedTalismans, clientData);
        if (pastedTalismans.length > 0) dto.talismans = pastedTalismans;

        // Guild shrines. Szerra's fork of the export carries them as
        // `guildCombatBuffLevels: { force, tempo, ... }` — keyed by the tail of the
        // shrine hrid, where everything on this side is keyed by guild-buff hrid,
        // so each one is resolved through the detail map on the way in. Shykai's
        // own exports have no such field, and an import that carries nothing is
        // left with no level map at all rather than an empty one: the upgrade
        // advisor reads a missing map as "we know nothing about this player's
        // guild" and an empty one as "guildless", and inventing the second from
        // the first would offer them every shrine from level 0.
        // Shykai's own export now carries `guildBuffs` (full hrid → level, combat shrines
        // only). Either block is honored; the short-key one wins when both are present,
        // as it is the one Toolasha writes alongside and can carry zeros.
        if (slotData.guildCombatBuffLevels || slotData.guildBuffs) {
            const { guildShrineLevels, guildCombatBuffs } = guildBuffsFromExportLevels(
                slotData.guildCombatBuffLevels,
                slotData.guildBuffs
            );
            dto.guildShrineLevels = guildShrineLevels;
            dto.guildCombatBuffs = guildCombatBuffs;
        }

        // Labyrinth scrolls (Toolasha extension — Shykai's own export carries
        // none of these). Filtered against the known combat scroll types so a
        // stray/renamed value from a hand-edited paste cannot land on the DTO.
        if (Array.isArray(slotData.scrollBuffs)) {
            dto.scrollBuffs = slotData.scrollBuffs.filter((typeHrid) => COMBAT_SCROLL_BUFF_TYPES.includes(typeHrid));
        }

        // Moo Pass (Toolasha extension): only the exporter's own is ever written
        if (slotData.mooPass === true) dto.mooPass = true;

        // Achievement combat buffs. Toolasha's own export (see
        // `buildShykaiExportPlayer`) carries the resolved buffs and their
        // off-set directly (`achievementCombatBuffs`/`achievementBuffsOff`),
        // so an Export → Import round trip needs no re-derivation — and it
        // also carries which caption applied (`achievementBuffsManual`),
        // since a manual-default player round-tripping through Export must
        // not come back relabelled "Derived from their completed
        // achievements" (that claim is specifically about a shared profile's
        // actual achievement data, which a manual-default player never had).
        // A plain Shykai export carries only completed-achievement hrids
        // (`achievements: {hrid: true}`), which is enough to derive the same
        // buffs a shared profile's are derived from — see
        // `deriveAchievementCombatBuffs`. Neither present falls back to the
        // same manual, defaulted-off buffs `buildPartyMemberDTO` offers a
        // party member with no achievement data at all.
        if (Array.isArray(slotData.achievementCombatBuffs) && slotData.achievementCombatBuffs.length) {
            dto.achievementCombatBuffs = slotData.achievementCombatBuffs;
            dto.achievementBuffsOff = Array.isArray(slotData.achievementBuffsOff)
                ? [...slotData.achievementBuffsOff]
                : [];
            if (slotData.achievementBuffsManual) {
                dto.achievementBuffsManual = true;
            } else {
                dto.achievementBuffsDerived = true;
            }
        } else if (slotData.achievements && typeof slotData.achievements === 'object') {
            const achievementDetailMap = clientData.achievementDetailMap;
            if (achievementDetailMap && Object.keys(achievementDetailMap).length) {
                const characterAchievements = Object.keys(slotData.achievements).map((hrid) => ({
                    achievementHrid: hrid,
                    isCompleted: !!slotData.achievements[hrid],
                }));
                const { buffs, activeTypeHrids } = deriveAchievementCombatBuffs(
                    characterAchievements,
                    achievementDetailMap
                );
                const activeSet = new Set(activeTypeHrids);
                dto.achievementCombatBuffs = buffs;
                dto.achievementBuffsOff = buffs
                    .filter((buff) => !activeSet.has(buff.typeHrid))
                    .map((buff) => buff.typeHrid);
                dto.achievementBuffsDerived = true;
            } else {
                const manualBuffs = manualAchievementCombatBuffs();
                dto.achievementCombatBuffs = manualBuffs;
                dto.achievementBuffsOff = manualBuffs.map((buff) => buff.typeHrid);
                dto.achievementBuffsManual = true;
            }
        } else {
            const manualBuffs = manualAchievementCombatBuffs();
            dto.achievementCombatBuffs = manualBuffs;
            dto.achievementBuffsOff = manualBuffs.map((buff) => buff.typeHrid);
            dto.achievementBuffsManual = true;
        }

        players.push(dto);
        names.push(slotName);
        // Kept beside the players, not on them: only the Lab has a use for it, and null says the export does not tell
        labyrinthSetups.push({
            levels: readShykaiLabyrinth(slotData.labyrinth),
            crates: Array.isArray(slotData.labyrinthCrates)
                ? slotData.labyrinthCrates.filter((hrid) => typeof hrid === 'string')
                : null,
        });

        const parts = [];
        if (clamped.size) parts.push(`${[...clamped].join(', ')} brought inside the game's limits`);
        if (cut.length) parts.push(`${cut.join(', ')} cut to fit the slots`);
        if (parts.length) notes.push({ slot, text: `${slotName}: ${parts.join('; ')}` });
    }

    if (!players.length) return null;

    return { players, names, skipped, notes, labyrinthSetups };
}

/**
 * `guildCombatBuffLevels` block (shrine-hrid-tail → level) for a player DTO's
 * `guildShrineLevels`, in the shape `parseShykaiImport` decodes above.
 *
 * `dto.guildShrineLevels` missing entirely (`null`/`undefined`) means this
 * player's guild was never read — "unknown" — and must produce no block at
 * all, the same distinction `parseShykaiImport`'s own decode comment draws:
 * a present block reads as an authoritative reading, and an all-zero one
 * decodes back to "confirmed guildless" (`{}`), which is a real answer, not
 * "unknown". Zero-filling this block for an unknown DTO would silently turn
 * "we never asked" into "confirmed guildless" on reimport. Once the DTO does
 * carry a level source (including a genuinely empty `{}`, i.e. guildless),
 * every known combat shrine is emitted, zeros included, since a level known
 * to be zero is real information — same reasoning as `buildGuildCombatBuffLevels`
 * in `combat-sim-export.js` (not reused directly: that one reads through a
 * level-source callback that a DTO's own object literal does not need).
 * @param {Object} dto - Player DTO
 * @returns {Object|null} Level map, or null when the DTO's guild is unknown, or
 *   when no combat shrine is known at all
 */
function buildGuildCombatBuffLevelsExport(dto) {
    if (dto.guildShrineLevels == null) return null;
    const detailMap = getGuildBuffDetailMap();
    const entries = Object.entries(detailMap).filter(([, detail]) => detail?.isCombat && detail.shrineHrid);
    if (!entries.length) return null;
    const levels = dto.guildShrineLevels;
    const out = {};
    for (const [buffHrid, detail] of entries) {
        out[detail.shrineHrid.split('/').pop()] = Math.max(0, Math.floor(Number(levels[buffHrid]) || 0));
    }
    return out;
}

/**
 * The `achievements` block Shykai's simulator reads (achievement hrid → done), from which it grants a tier's buff
 * once the whole tier is done. The player's build holds only the buffs, so every achievement of a combat tier says
 * whether that tier's buff is on. A false is written too: Shykai leaves the boxes it is not told about as they were.
 * @param {Object} dto - Player DTO
 * @param {Object|null} [gameData]
 * @returns {Object|null} Null when the achievement list is not loaded
 */
function shykaiAchievements(dto, gameData) {
    const detailMap = gameData?.achievementDetailMap ?? dataManager.getInitClientData?.()?.achievementDetailMap;
    const active = new Set(activeAchievementBuffTypes(dto));
    const tierOn = new Map(
        MANUAL_ACHIEVEMENT_COMBAT_BUFFS.map(({ tierHrid, typeHrid }) => [tierHrid, active.has(typeHrid)])
    );
    const entries = Object.entries(detailMap || {})
        .filter(([, detail]) => tierOn.has(detail?.tierHrid))
        .map(([hrid, detail]) => [hrid, tierOn.get(detail.tierHrid)]);
    return entries.length > 0 ? Object.fromEntries(entries) : null;
}

/**
 * Turn a sim editor player DTO back into the Shykai/Toolasha export format
 * `parseShykaiImport` accepts, so a build made or edited in the Configure tab
 * can be exported and re-imported (by this or another Toolasha session)
 * without losing anything the import side reads.
 *
 * Guild shrine levels and achievement buffs are written twice: as Toolasha's own
 * keys (`guildCombatBuffLevels`, `achievementCombatBuffs`/`achievementBuffsOff`),
 * which `parseShykaiImport` prefers and which alone can say "unknown" or "switched
 * off", and as the `guildBuffs` and `achievements` Shykai's simulator reads.
 * `scrollBuffs` is a Toolasha extension a plain Shykai-format importer ignores.
 *
 * @param {Object} dto - Player DTO from the sim editor
 * @param {string} name - Display name to carry in the export's `name` field
 * @param {Object|null} [gameData] - The editor's game data (the Combat Sim's test-server rules overlay has the
 *   talisman lines live lacks); the page's when left out
 * @returns {Object} Single-player export object, ready for `JSON.stringify`
 */
export function buildShykaiExportPlayer(dto, name, gameData) {
    const player = {
        attackLevel: dto.attackLevel || 1,
        magicLevel: dto.magicLevel || 1,
        meleeLevel: dto.meleeLevel || 1,
        rangedLevel: dto.rangedLevel || 1,
        defenseLevel: dto.defenseLevel || 1,
        staminaLevel: dto.staminaLevel || 1,
        intelligenceLevel: dto.intelligenceLevel || 1,
        equipment: [],
    };
    // The level stays a number (1) for Shykai and older builds, which read it as a level; the extra key is ignored
    // by them and lets this side's import keep the level unknown rather than reading it as a real level 1
    if (dto.intelligenceUnknown) player.intelligenceUnknown = true;
    // The talismans in the shape `importedSimTalismans` reads (`player.slottedTalismans`, the field the Shykai
    // simulator uses), so Export then Import keeps them. Left out when the player has none, as before.
    if (Array.isArray(dto.talismans) && dto.talismans.length > 0) {
        // The local player's DTO also carries their skilling talismans, and the DTO drops each talisman's own
        // type (toSimTalismans), so the type is read from its lines: the game sets it per talisman, so a talisman
        // is combat when every line is. With no detail map combat cannot be told from skilling, and a skilling
        // line written under the combat type would mislead other tools, so nothing is written.
        const detailMap =
            gameData?.talismanModifierDetailMap ?? dataManager.getInitClientData?.()?.talismanModifierDetailMap;
        const isCombat = (t) =>
            Array.isArray(t.modifiers) &&
            t.modifiers.length > 0 &&
            t.modifiers.every((m) => detailMap?.[m.hrid]?.talismanTypeHrid === COMBAT_TALISMAN_TYPE);
        player.slottedTalismans = detailMap
            ? dto.talismans.filter(isCombat).map((t) => ({
                  talismanTypeHrid: COMBAT_TALISMAN_TYPE,
                  slotIndex: t.slotIndex,
                  modifiers: t.modifiers.map((m) => ({ hrid: m.hrid, grade: m.grade })),
              }))
            : [];
        if (player.slottedTalismans.length === 0) delete player.slottedTalismans;
    }
    for (const [slotType, item] of Object.entries(dto.equipment || {})) {
        if (!item?.hrid) continue;
        player.equipment.push({
            // A real Shykai export's itemLocationHrid is /item_locations/*,
            // not Toolasha's canonical /equipment_types/* slot key — see the
            // TLA-045 comment on parseShykaiImport's own equipment read,
            // above, whose own example is a two-handed weapon at
            // /item_locations/two_hand. The tail matches the equipment type's
            // own for every slot the sim editor carries (including two_hand),
            // confirmed against that comment and the real-shaped equipment
            // fixtures throughout this file's own tests. parseShykaiImport
            // itself never reads this back (it resolves slots from itemHrid
            // alone), but an external Shykai-format simulator does, so a
            // wrong location here would silently misplace gear there.
            itemLocationHrid: slotType.replace('/equipment_types/', '/item_locations/'),
            itemHrid: item.hrid,
            enhancementLevel: item.enhancementLevel || 0,
        });
    }

    const triggerMap = {};
    const addTriggers = (hrid, triggers) => {
        // A cleared list ([]) is written as an empty list, not left out: a missing key reads back as
        // "follow the game's defaults" (null), which would undo the clearing on re-import
        if (!hrid || !Array.isArray(triggers)) return;
        triggerMap[hrid] = triggers.map((t) => ({
            dependencyHrid: t.dependencyHrid,
            conditionHrid: t.conditionHrid,
            comparatorHrid: t.comparatorHrid,
            value: t.value || 0,
        }));
    };

    const food = { '/action_types/combat': [] };
    for (let i = 0; i < 3; i++) {
        const slot = (dto.food || [])[i];
        food['/action_types/combat'].push({ itemHrid: slot?.hrid || '' });
        if (slot?.hrid) addTriggers(slot.hrid, slot.triggers);
    }

    const drinks = { '/action_types/combat': [] };
    for (let i = 0; i < 3; i++) {
        const slot = (dto.drinks || [])[i];
        drinks['/action_types/combat'].push({ itemHrid: slot?.hrid || '' });
        if (slot?.hrid) addTriggers(slot.hrid, slot.triggers);
    }

    const abilities = [];
    for (let i = 0; i < 5; i++) {
        const slot = (dto.abilities || [])[i];
        abilities.push({ abilityHrid: slot?.hrid || '', level: slot?.level || 1 });
        if (slot?.hrid) addTriggers(slot.hrid, slot.triggers);
    }

    const exportObj = {
        player,
        food,
        drinks,
        abilities,
        triggerMap,
        houseRooms: { ...(dto.houseRooms || {}) },
        name: name || 'Player',
        zone: '/actions/combat/fly',
    };

    const guildCombatBuffLevels = buildGuildCombatBuffLevelsExport(dto);
    if (guildCombatBuffLevels) {
        exportObj.guildCombatBuffLevels = guildCombatBuffLevels;
        // Zeros are left out, which Shykai reads as no buff
        const guildBuffs = Object.fromEntries(
            Object.entries(getGuildBuffDetailMap())
                .filter(([, detail]) => detail?.isCombat && detail.shrineHrid)
                .map(([hrid, detail]) => [hrid, guildCombatBuffLevels[detail.shrineHrid.split('/').pop()]])
                .filter(([, level]) => level > 0)
        );
        if (Object.keys(guildBuffs).length > 0) exportObj.guildBuffs = guildBuffs;
    }

    if (Array.isArray(dto.achievementCombatBuffs) && dto.achievementCombatBuffs.length) {
        exportObj.achievementCombatBuffs = dto.achievementCombatBuffs;
        exportObj.achievementBuffsOff = Array.isArray(dto.achievementBuffsOff) ? [...dto.achievementBuffsOff] : [];
        // Provenance: whether the Configure tab's caption should read "Derived
        // from their completed achievements" or the manual-default one.
        // Without this, reimporting a manual-default player always relabels
        // it "Derived" — a claim about actual achievement data this player
        // never had.
        exportObj.achievementBuffsManual = Boolean(dto.achievementBuffsManual);

        const achievements = shykaiAchievements(dto, gameData);
        if (achievements) exportObj.achievements = achievements;
    }

    if (dto.mooPass === true) exportObj.mooPass = true;

    if (Array.isArray(dto.scrollBuffs) && dto.scrollBuffs.length) {
        exportObj.scrollBuffs = [...dto.scrollBuffs];
    }

    return exportObj;
}

/**
 * Whether a consumable goes in a drink slot rather than a food slot.
 * @param {string} hrid - Item hrid
 * @param {Object} itemDetailMap - The game's item map
 * @returns {boolean}
 */
function isDrinkHrid(hrid, itemDetailMap) {
    return (
        hrid.includes('/drinks/') ||
        hrid.includes('coffee') ||
        Boolean(itemDetailMap[hrid]?.categoryHrid?.includes('drink'))
    );
}

/**
 * Fill a DTO's food and drink slots, three of each, padded with null.
 * @param {Object} dto - Player DTO; `food` and `drinks` are replaced
 * @param {Array<string>} hrids - Consumable hrids in slot order
 * @param {Object} itemDetailMap - The game's item map
 * @param {(hrid: string) => Array|null} buildTriggers - Trigger DTOs for a hrid
 */
function fillConsumables(dto, hrids, itemDetailMap, buildTriggers) {
    dto.food = [];
    dto.drinks = [];
    for (const hrid of hrids) {
        if (!hrid) continue;
        const slots = isDrinkHrid(hrid, itemDetailMap) ? dto.drinks : dto.food;
        if (slots.length < 3) slots.push({ hrid, triggers: buildTriggers(hrid) });
    }
    while (dto.food.length < 3) dto.food.push(null);
    while (dto.drinks.length < 3) dto.drinks.push(null);
}

/**
 * Trigger DTOs for a hrid, read off a raw trigger map.
 * @param {Object} triggerMap - hrid → raw trigger rows
 * @returns {(hrid: string) => Array|null}
 */
function triggerBuilder(triggerMap) {
    return (hrid) => {
        const rawTriggers = triggerMap[hrid];
        if (!Array.isArray(rawTriggers)) return null;
        return rawTriggers.map((t) => ({
            dependencyHrid: t.dependencyHrid,
            conditionHrid: t.conditionHrid,
            comparatorHrid: t.comparatorHrid,
            value: t.value || 0,
        }));
    };
}

/**
 * Fill a DTO's five ability slots: the special ability in slot 0, the rest after it.
 * @param {Object} dto - Player DTO; `abilities` is replaced
 * @param {Array<Object>} equippedAbilities - `{abilityHrid, level, slotNumber?}` rows
 * @param {Object} clientData - initClientData
 * @param {(hrid: string) => Array|null} buildTriggers - Trigger DTOs for a hrid
 */
function fillAbilities(dto, equippedAbilities, clientData, buildTriggers) {
    dto.abilities = [null, null, null, null, null];
    let normalAbilityIndex = 1;
    // The engine casts in slot order and stops at the first usable ability, so rows
    // arriving out of slot order would change cast priority. Rows without a slot
    // number keep their place (the sort is stable).
    const slotOf = (row) => (Number.isFinite(row?.slotNumber) ? row.slotNumber : Number.MAX_SAFE_INTEGER);
    const bySlot = [...(equippedAbilities || [])].sort((a, b) => slotOf(a) - slotOf(b));
    for (const ability of bySlot) {
        if (!ability?.abilityHrid) continue;
        const isSpecial = clientData?.abilityDetailMap?.[ability.abilityHrid]?.isSpecialAbility || false;
        const abilityDTO = {
            hrid: ability.abilityHrid,
            level: ability.level || 1,
            triggers: buildTriggers(ability.abilityHrid),
        };
        if (isSpecial) {
            dto.abilities[0] = abilityDTO;
        } else if (normalAbilityIndex < 5) {
            dto.abilities[normalAbilityIndex++] = abilityDTO;
        }
    }
}

/**
 * Put a shared loadout (the game's View Loadout, `loadout_shared`) on a DTO: its
 * gear with enhancement levels, its abilities with levels, its food and drinks,
 * and its triggers. Skill levels, house rooms and buffs are left as they are — a
 * loadout does not carry them.
 *
 * Gear goes in by the item's own equipment type, so the loadout's
 * `/item_locations/<slot>` keys never need translating.
 *
 * @param {Object} dto - Player DTO, changed in place
 * @param {Object} loadout - The `loadout` payload
 * @param {Object} clientData - initClientData
 * @returns {boolean} False, and the DTO untouched, when there is no loadout to apply
 */
export function applySharedLoadoutToDTO(dto, loadout, clientData) {
    if (!dto || !loadout || loadout.hasLoadout === false) return false;
    const itemDetailMap = clientData?.itemDetailMap || {};
    const buildTriggers = triggerBuilder({
        ...(loadout.abilityCombatTriggersMap || {}),
        ...(loadout.consumableCombatTriggersMap || {}),
    });

    dto.equipment = {};
    for (const item of Object.values(loadout.wearableItemMap || {})) {
        // A capture restored from storage can name a belt under its old hrid: it resolves to the one listed now
        const hrid = resolveBeltHrid(item?.itemHrid, itemDetailMap);
        const type = itemDetailMap[hrid]?.equipmentDetail?.type;
        if (!type) continue;
        dto.equipment[type] = { hrid, enhancementLevel: item.enhancementLevel || 0 };
    }

    // The loadout's own talismans when it lists them. A loadout that says nothing about them does not get the
    // profile's current ones: those belong to whatever the player wore when the profile was shared, and pairing
    // them with another loadout's belt would invent a build. No talismans is the pessimistic side.
    const loadoutTalismans = sharedSlottedTalismans(loadout.slottedTalismans);
    if (loadoutTalismans && loadoutTalismans.length > 0) dto.talismans = loadoutTalismans;
    else delete dto.talismans;

    if (Array.isArray(loadout.combatConsumables)) {
        fillConsumables(
            dto,
            loadout.combatConsumables.map((row) => row?.itemHrid),
            itemDetailMap,
            buildTriggers
        );
    }
    if (Array.isArray(loadout.equippedAbilities)) {
        fillAbilities(dto, loadout.equippedAbilities, clientData, buildTriggers);
    }
    return true;
}

/**
 * Build a player DTO from a cached party member profile.
 * @param {Object} profile - Profile data with .profile sub-object
 * @param {Object} clientData - initClientData
 * @param {Object} battleData - Battle data (optional, for consumable detection)
 * @returns {Object} Player DTO in engine format
 */
function buildPartyMemberDTO(profile, clientData, battleData) {
    const itemDetailMap = clientData?.itemDetailMap || {};

    // A shared profile carries which achievements are completed
    // (characterAchievements: achievementHrid + isCompleted) but not the
    // resolved per-action-type combat buff a completed tier grants — that
    // field is server-side only. It can still be derived: cross-referencing
    // characterAchievements against the game's own achievementDetailMap (hrid
    // → tierHrid) gives, per tier, whether every achievement in it is done —
    // exactly the condition the game's Achievement Buffs popup highlights a
    // buff on. When both pieces are available, pre-check the buffs that tier
    // actually earned instead of leaving everything unchecked.
    // achievementBuffsManual/achievementBuffsDerived flag the Configure
    // section to render the matching caption; either way the checkboxes stay
    // manually toggleable, since a derivation from a possibly-stale shared
    // profile is a starting point, not a guarantee.
    const characterAchievements = profile.profile?.characterAchievements;
    const achievementDetailMap = clientData?.achievementDetailMap;
    let achievementCombatBuffs;
    let achievementBuffsOff;
    let achievementBuffsManual = false;
    let achievementBuffsDerived = false;

    if (Array.isArray(characterAchievements) && achievementDetailMap && Object.keys(achievementDetailMap).length) {
        const { buffs, activeTypeHrids } = deriveAchievementCombatBuffs(characterAchievements, achievementDetailMap);
        const activeSet = new Set(activeTypeHrids);
        achievementCombatBuffs = buffs;
        achievementBuffsOff = buffs.filter((buff) => !activeSet.has(buff.typeHrid)).map((buff) => buff.typeHrid);
        achievementBuffsDerived = true;
    } else {
        const manualAchievementBuffs = manualAchievementCombatBuffs();
        achievementCombatBuffs = manualAchievementBuffs;
        achievementBuffsOff = manualAchievementBuffs.map((buff) => buff.typeHrid);
        achievementBuffsManual = true;
    }

    const dto = {
        staminaLevel: 1,
        intelligenceLevel: 1,
        attackLevel: 1,
        meleeLevel: 1,
        defenseLevel: 1,
        rangedLevel: 1,
        magicLevel: 1,
        hrid: 'player',
        // Whose profile this is, so a guild-mate can be told from a stranger (shrine buildings are guild-wide).
        // Absent for a profile that names no character
        // A shared profile (live, test server 2026-11-24: `{type, profile, characterID, characterName, timestamp}`)
        // carries `profile.guildId` (a number, e.g. 899) and `guildBuffLevelMap`, and no guild building levels
        ...(profile.characterID != null ? { characterID: profile.characterID } : {}),
        ...(profile.profile?.guildId != null ? { guildId: profile.profile.guildId } : {}),
        debuffOnLevelGap: 0,
        equipment: {},
        food: [],
        drinks: [],
        abilities: [],
        houseRooms: {},
        // No `guildShrineLevels` here: a profile that carries no `guildBuffLevelMap` says nothing about the
        // player's shrines, and an empty map would read as "every shrine at Lv0", so the advisor would offer
        // Lv0 to Lv1 rows for a guild nobody read. Set below, only when the map is there
        guildCombatBuffs: [],
        achievementCombatBuffs,
        achievementBuffsOff,
        achievementBuffsManual,
        achievementBuffsDerived,
        // Unknown for anyone but the current character: no Moo Pass wisdom
        mooPass: false,
    };
    // The game mode the player's shared profile reports ('standard', 'ironcow', 'legacy_ironcow'), when it
    // carries one: an Iron Cow player sells nothing on the market, so what their resale is worth depends on it
    const gameMode = profile.profile?.sharableCharacter?.gameMode;
    if (typeof gameMode === 'string' && gameMode) dto.gameMode = gameMode;

    // Extract skill levels
    for (const skill of profile.profile?.characterSkills || []) {
        const skillName = skill.skillHrid?.split('/').pop();
        const key = skillName + 'Level';
        if (dto[key] !== undefined) {
            dto[key] = skill.level || 1;
        }
    }
    // A profile that does not carry the Intelligence skill leaves the default 1: not a level to lock slots by
    if (!(profile.profile?.characterSkills || []).some((skill) => skill.skillHrid === '/skills/intelligence')) {
        dto.intelligenceUnknown = true;
    }

    // Extract equipment from wearableItemMap → keyed by equipmentDetail.type
    if (profile.profile?.wearableItemMap) {
        for (const key in profile.profile.wearableItemMap) {
            const item = profile.profile.wearableItemMap[key];
            // A stored profile can name a belt under its old hrid: it resolves to the one listed now
            const hrid = resolveBeltHrid(item.itemHrid, itemDetailMap);
            const itemDetail = itemDetailMap[hrid];
            if (!itemDetail?.equipmentDetail?.type) continue;
            dto.equipment[itemDetail.equipmentDetail.type] = {
                hrid,
                enhancementLevel: item.enhancementLevel || 0,
            };
        }
    }

    // The talismans this player's shared profile lists as slotted (only theirs, never the local player's). A
    // profile without the field carries none.
    const profileTalismans = sharedSlottedTalismans(profile.profile?.slottedTalismans);
    if (profileTalismans && profileTalismans.length > 0) dto.talismans = profileTalismans;

    // Try to get consumables from battle data first
    // ...unless the teammate shared their profile after this tab received the battle: then the profile's food,
    // drinks and triggers are the newer ones. Unknown on either side keeps the battle first, and so does a
    // profile with no consumable trigger map or an empty one (its kit is read from that map's keys).
    const battleAt = battleData && battleData === dataManager.battleData ? dataManager.battleDataReceivedAt : null;
    const profileKit = profile?.profile?.consumableCombatTriggersMap;
    const profileNewer =
        Boolean(profileKit && typeof profileKit === 'object' && Object.keys(profileKit).length > 0) &&
        Number.isFinite(battleAt) &&
        Number.isFinite(profile?.timestamp) &&
        profile.timestamp > battleAt;
    let battlePlayer = null;
    if (battleData?.players && !profileNewer) {
        battlePlayer = battleData.players.find((p) => p.character?.id === profile.characterID);
    }
    // Build trigger map — prefer battle data triggers over profile triggers (battle data is usually fresher)
    const triggerMap = {
        ...(battlePlayer?.abilityCombatTriggersMap || profile.profile?.abilityCombatTriggersMap || {}),
        ...(battlePlayer?.consumableCombatTriggersMap || profile.profile?.consumableCombatTriggersMap || {}),
    };

    const buildTriggerDTOs = triggerBuilder(triggerMap);

    // Consumables: prefer battle data, fall back to trigger map keys
    const consumableHrids = battlePlayer?.combatConsumables
        ? battlePlayer.combatConsumables.map((consumable) => consumable.itemHrid)
        : Object.keys(profile.profile?.consumableCombatTriggersMap || {});
    fillConsumables(dto, consumableHrids, itemDetailMap, buildTriggerDTOs);

    fillAbilities(dto, profile.profile?.equippedAbilities || [], clientData, buildTriggerDTOs);

    // House rooms
    if (profile.profile?.characterHouseRoomMap) {
        for (const house of Object.values(profile.profile.characterHouseRoomMap)) {
            dto.houseRooms[house.houseRoomHrid] = house.level;
        }
    }

    // Guild shrine levels — the game now shares each player's shrine levels on
    // their profile (guildBuffLevelMap). The server does not pre-compute their
    // combat buffs the way it does for your own character, so synthesize them so
    // an imported character fights with its shrines, not without.
    if (profile.profile?.guildBuffLevelMap) {
        const { guildShrineLevels, guildCombatBuffs } = buildGuildBuffsFromLevels(profile.profile.guildBuffLevelMap);
        dto.guildShrineLevels = guildShrineLevels;
        dto.guildCombatBuffs = guildCombatBuffs;
    }

    return dto;
}

/**
 * Calculate combat level for level gap debuff.
 *
 * A simulated party has no native `combatDetails.combatLevel`, so it is derived
 * from the same formula the game uses (utils/combat-level.js) — and left
 * unfloored, because the server-side Level Malus reads the raw whole-skill
 * Combat Level rather than the integer the game displays.
 * @param {Object} dto - Player DTO
 * @returns {number} Raw (unfloored) combat level
 */
function calcCombatLevel(dto) {
    return combatLevel({
        stamina: dto.staminaLevel,
        intelligence: dto.intelligenceLevel,
        attack: dto.attackLevel,
        defense: dto.defenseLevel,
        melee: dto.meleeLevel,
        ranged: dto.rangedLevel,
        magic: dto.magicLevel,
    }).exact;
}

/**
 * Recompute every player's level-gap debuff for a roster, in place.
 *
 * This is the same arithmetic `buildAllPlayerDTOs()` applies below when it
 * first builds a party — extracted here so the sim editor can re-run it
 * after replacing, adding or removing a player. The debuff is measured
 * against whoever in the roster is highest level, so any of those three
 * changes can move who that is (or whether there even is anyone to be below
 * any more); leaving every other member's `debuffOnLevelGap` at whatever it
 * was for the *old* roster pays, or dodges, a penalty that no longer
 * applies, and every XP/drop/profit figure downstream of it with it.
 * @param {Array<Object>} players - Player DTOs, mutated in place; falsy entries are skipped
 */
export function recomputeLevelGapDebuffs(players) {
    const list = Array.isArray(players) ? players.filter(Boolean) : [];
    if (!list.length) return;
    const gaps = partyLevelGaps(list.map((p) => calcCombatLevel(p)));
    list.forEach((player, index) => (player.debuffOnLevelGap = gaps[index] ?? 0));
}

/**
 * Build player DTOs for all party members (or solo if not in a party).
 * Auto-detects party from characterData and loads cached profiles.
 *
 * `profileStatus` has one entry per other party member, in party order, saying how old their
 * cached profile is and whether it carries any gear — see `shared-profile-status.js`. A member
 * with no cached profile has `hrid: null` and is also named in `missingMembers`. `gearSource` says
 * whether a loaded member's gear came from a captured party loadout (`'loadout'`, with its
 * `loadoutCapturedAt`) or from the gear worn in their profile (`'profile'`).
 *
 * @returns {Promise<{players: Array, playerInfo: Array<{hrid: string, name: string}>, selfHrid: string,
 *   missingMembers: Array<string>, missingMemberIds: Array<string>, profileStatus: Array<Object>}>} Empty when the character
 *   changed while the cached profiles were being read
 * @param {Object} [options]
 * @param {boolean} [options.selfOnly=false] - Build only this character, in a party or not
 */
export async function buildAllPlayerDTOs({ selfOnly = false } = {}) {
    const characterData = dataManager.characterData;
    const clientData = dataManager.getInitClientData();
    const empty = {
        players: [],
        playerInfo: [],
        selfHrid: 'player1',
        missingMembers: [],
        missingMemberIds: [],
        profileStatus: [],
    };

    if (!characterData) {
        return empty;
    }

    // Not `partyInfo.partySlotMap` directly: that map is frozen at page load and
    // is emptied outright mid-dungeon, so the party the user is actually in went
    // unseen until a reload. `getPartyMembers()` takes the newer of the roster
    // the last battle stated and the last login map that names anyone. One filled slot is a solo
    // character with the map the game always sends, and an empty map is the
    // mid-dungeon hole — both belong on the solo path, which used to produce an
    // empty player list for the latter.
    const partyMembers = dataManager.getPartyMembers?.().members || [];

    if (selfOnly || partyMembers.length < 2) {
        // Solo mode
        const selfDTO = buildPlayerDTO();
        if (!selfDTO) return empty;
        return {
            players: [selfDTO],
            playerInfo: [{ hrid: selfDTO.hrid, name: characterData.character?.name || 'Player 1' }],
            selfHrid: selfDTO.hrid,
            missingMembers: [],
            missingMemberIds: [],
            profileStatus: [],
        };
    }

    // The party and self were read from this character; the self DTO below is built live after
    // the await, so a switch landing inside it would pair one character's party with another's gear
    const ownerId = characterData.character?.id;

    // Party mode — load profile list from IndexedDB
    let profileList = [];
    try {
        profileList = (await storage.getJSON('profile_list', 'combatExport', null)) || [];
    } catch (error) {
        console.error('[CombatSimAdapter] Failed to load profile list:', error);
    }
    if (!Array.isArray(profileList)) profileList = [];
    if (String(dataManager.characterData?.character?.id) !== String(ownerId)) return empty;
    const now = Date.now();

    // Get battle data for consumable detection
    const battleData = dataManager.battleData || null;

    const players = [];
    const playerNames = [];
    const missingMembers = [];
    const missingMemberIds = [];
    const profileStatus = [];
    let selfHrid = null;
    let slotIndex = 1;

    for (const member of partyMembers) {
        if (String(member.characterID) === String(ownerId)) {
            // Self
            const selfDTO = buildPlayerDTO();
            if (selfDTO) {
                selfDTO.hrid = 'player' + slotIndex;
                selfHrid = selfDTO.hrid;
                players.push(selfDTO);
                playerNames.push(characterData.character.name || 'Player ' + slotIndex);
            }
        } else {
            // Party member — look up in profile list (IndexedDB, cross-session)
            const profile = profileList.find((p) => String(p?.characterID) === String(member.characterID));

            if (profile) {
                const memberDTO = buildPartyMemberDTO(profile, clientData, battleData);
                memberDTO.hrid = 'player' + slotIndex;
                // A party loadout the game shared (View Loadout) is the build they fight in; the
                // profile is what they happened to be wearing when it was opened. Levels, house
                // and buffs stay the profile's — a loadout carries none of them.
                const shared = getLoadout(member.characterID, VIEW_LOADOUT_CONTEXT.Party);
                const usedLoadout = shared?.hasLoadout
                    ? applySharedLoadoutToDTO(memberDTO, shared.loadout, clientData)
                    : false;
                players.push(memberDTO);
                const name = profile.characterName || 'Player ' + slotIndex;
                playerNames.push(name);
                const status = sharedProfileStatus(profile, now);
                profileStatus.push({
                    hrid: memberDTO.hrid,
                    name,
                    ...status,
                    gearless: usedLoadout ? !Object.keys(memberDTO.equipment).length : status.gearless,
                    gearSource: usedLoadout ? 'loadout' : 'profile',
                    loadoutCapturedAt: usedLoadout ? shared.capturedAt : null,
                });
            } else {
                const name = member.characterName || 'Unknown';
                missingMembers.push(name);
                missingMemberIds.push(String(member.characterID));
                profileStatus.push({ hrid: null, name, ...sharedProfileStatus(null, now) });
            }
        }
        slotIndex++;
    }

    // Calculate level gap debuff. The formula is shared with the live drop model
    // in utils/dungeon-level-gap.js — kept in one place because the two used to
    // disagree about the same party, the sim predicting a fraction of the loot
    // and the panel afterwards calling that same player unlucky for it.
    recomputeLevelGapDebuffs(players);

    // Build playerInfo: hrid → name mapping in player order, for tab rendering
    const playerInfo = players.map((p, i) => ({ hrid: p.hrid, name: playerNames[i] }));

    return {
        players,
        playerInfo,
        selfHrid: selfHrid || players[0]?.hrid || 'player1',
        missingMembers,
        missingMemberIds,
        profileStatus,
    };
}

/**
 * Get a sorted list of combat zones for the zone dropdown.
 * @param {Object|null} [clientData] - initClientData to read (the Combat Sim's test-rules overlay); live when left out
 * @returns {Array<{hrid: string, name: string, isDungeon: boolean, maxSpawnCount: number, maxDifficulty: number, sortIndex: number}>} Sorted zone list
 */
export function getCombatZones(clientData = dataManager.getInitClientData()) {
    if (!clientData?.actionDetailMap) {
        return [];
    }

    const zones = [];

    for (const [hrid, action] of Object.entries(clientData.actionDetailMap)) {
        if (action.type !== '/action_types/combat') continue;

        zones.push({
            hrid,
            name: action.name,
            isDungeon: action.combatZoneInfo?.isDungeon || false,
            maxSpawnCount: action.combatZoneInfo?.fightInfo?.randomSpawnInfo?.maxSpawnCount || 1,
            maxDifficulty: action.maxDifficulty || 0,
            sortIndex: action.sortIndex ?? 0,
        });
    }

    // Sort by sortIndex for consistent ordering
    zones.sort((a, b) => a.sortIndex - b.sortIndex);

    return zones;
}

/**
 * The labyrinth panel's own room order, keyed by monster name.
 *
 * `combatMonsterDetailMap` carries no ordering field of its own — its key
 * order is alphabetical, an artifact of how the client serializes the map,
 * not a game-chosen order. The labyrinth's `/actions/labyrinth/explore`
 * action has an empty `combatZoneInfo`, so there is no spawn list to read one
 * from either.
 *
 * `chatIconDetailMap` does carry a `sortIndex` for every labyrinth monster
 * (each has a matching chat icon, named after it), and that order was checked
 * live against the Labyrinth panel's own DOM: Shadow Archer, Pyre Hunter,
 * Frost Sniper, Siren, Salamander, Dryad, Giant Scorpion, Giant Mantis,
 * Cyclops, Mimic — sortIndex 471 through 480, in that order, matching the
 * panel exactly. It is a real if unrelated source; do not "fix" this back to
 * name order without re-checking the panel.
 *
 * Matched by name rather than hrid: a monster's hrid lives under
 * `/combat_monsters/...` and its chat icon's under `/chat_icons/...`, so the
 * two namespaces never line up on their own.
 *
 * @returns {Map<string, number>} Monster name -> chat icon sortIndex
 */
function labyrinthRoomOrderByName() {
    const clientData = dataManager.getInitClientData();
    const order = new Map();
    for (const icon of Object.values(clientData?.chatIconDetailMap || {})) {
        if (icon?.name && Number.isFinite(icon.sortIndex)) order.set(icon.name, icon.sortIndex);
    }
    return order;
}

/**
 * Get all labyrinth monsters in the labyrinth panel's own room order.
 *
 * A monster with no chat-icon match (name lookup miss, or a future room the
 * chat icons have not caught up to) falls back after every ordered monster,
 * alphabetically among the other unordered ones — never dropped, never
 * placed at a random position.
 * @returns {Array<{hrid: string, name: string}>}
 */
export function getLabyrinthMonsters() {
    const clientData = dataManager.getInitClientData();
    if (!clientData?.combatMonsterDetailMap) return [];

    const roomOrder = labyrinthRoomOrderByName();
    return Object.values(clientData.combatMonsterDetailMap)
        .filter((m) => m.isLabyrinthMonster === true)
        .map((m) => ({ hrid: m.hrid, name: m.name }))
        .sort((a, b) => {
            const aOrder = roomOrder.get(a.name);
            const bOrder = roomOrder.get(b.name);
            if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
            if (aOrder !== undefined) return -1;
            if (bOrder !== undefined) return 1;
            return a.name.localeCompare(b.name);
        });
}

/**
 * Get the player's current combat zone and difficulty tier from characterActions.
 * @returns {{zoneHrid: string, difficultyTier: number, isDungeon: boolean}|null} Current zone info or null
 */
export function getCurrentCombatZone() {
    const characterData = dataManager.characterData;
    const clientData = dataManager.getInitClientData();

    // The running action is the lowest-ordinal unfinished combat action, not
    // the first one in array order — a requeued repeat sits first with a higher
    // ordinal. Reading array[0] here mis-stamped dungeon recordings with a
    // queued normal zone's hrid. includeFinished keeps a zone nameable the
    // instant combat ends, matching the old "return the first combat action"
    // behaviour a segment fold relies on.
    //
    // The live queue leads: `characterData.characterActions` is the login
    // snapshot, which no queue message updates. It stays as the fallback so a
    // zone the live queue has already dropped is still named as before.
    const action =
        runningCombatAction(dataManager.getCurrentActions?.(), { includeFinished: true }) ||
        runningCombatAction(characterData?.characterActions, { includeFinished: true });
    if (!action) {
        return null;
    }

    const isDungeon = clientData?.actionDetailMap?.[action.actionHrid]?.combatZoneInfo?.isDungeon || false;
    return {
        zoneHrid: action.actionHrid,
        difficultyTier: action.difficultyTier || 0,
        isDungeon,
    };
}

/**
 * Extract community buff levels from characterData for the simulation.
 * @returns {{comExp: number, comDrop: number}} Community buff levels (0 if not active)
 */
export function getCommunityBuffs() {
    const mooPassBuffs = dataManager.getMooPassBuffs();
    return {
        mooPass: mooPassBuffs && mooPassBuffs.length > 0,
        comExp: dataManager.getCommunityBuffLevel('/community_buff_types/experience') || 0,
        comDrop: dataManager.getCommunityBuffLevel('/community_buff_types/combat_drop_quantity') || 0,
    };
}

/**
 * Apply a named loadout snapshot to a player DTO (mutates dto in place).
 * Extracted from CombatSimUI._applyLoadoutToDTO so both the sim UI and task display can use it.
 * @param {Object} dto - Player DTO to mutate
 * @param {string|Object} snapshotName - Loadout snapshot name, or the snapshot itself
 * @param {Object} gameData - Game data payload from buildGameDataPayload()
 * @param {Object} [options]
 * @param {boolean} [options.keepWorn] - The DTO is the local character's own: a gear slot (and talisman slot) the
 *   loadout leaves blank keeps what is worn now, as the game does. Never for another player's DTO, whose worn gear
 *   is not this character's. Blank food and drink slots are cleared either way
 * @returns {boolean} True if snapshot was found and applied, false otherwise
 */
export function applyLoadoutSnapshotToDTO(dto, snapshotName, gameData, { keepWorn = false } = {}) {
    // Multi-bundle build: the sim bundle loads before combat, and the loadout
    // store is a stateful singleton fed by the websocket in the combat bundle.
    // Reach that shared copy through the bridge at call time; the bundled import
    // is only the dev-standalone fallback. Using the sim bundle's own (unfed)
    // copy here left every loadout unresolved — a naked DTO, and every combat
    // room simmed at 0%.
    const store = loadoutSnapshot() || bundledLoadoutSnapshot;
    // A snapshot object is taken as given: a caller holding a loadout by the
    // server's id must not be sent back through a name lookup, which picks the
    // first of two loadouts that share a name
    const snapshot =
        snapshotName && typeof snapshotName === 'object'
            ? snapshotName
            : store.getAllSnapshots().find((s) => s.name === snapshotName);
    if (!snapshot) return false;

    const itemDetailMap = gameData.itemDetailMap || {};
    const abilityDetailMap = gameData.abilityDetailMap || {};
    const characterData = dataManager.characterData;

    // Convert equipment: snapshot uses itemHrid, DTO keys by equipmentDetail.type.
    // The levels come from resolveEquipment rather than the stored ones — a
    // loadout in "highest owned" mode wears whatever the best copy is now, and
    // the stored level is only a reading from when it was last saved.
    const newEquipment = {};
    const pieces = store.resolveEquipment(snapshot);
    const kit = keepWorn
        ? [...overlayLoadoutOnWorn(dataManager.getEquipment?.(), pieces, itemDetailMap).values()]
        : pieces;
    for (const equip of kit) {
        // A loadout saved before the belt rename names its belt by the old hrid: it resolves to the one listed now
        const hrid = resolveBeltHrid(equip.itemHrid, itemDetailMap);
        const equipType = itemDetailMap[hrid]?.equipmentDetail?.type;
        if (equipType) {
            newEquipment[equipType] = {
                hrid,
                enhancementLevel: equip.enhancementLevel,
            };
        }
    }
    dto.equipment = newEquipment;

    // The loadout's talismans, over the slotted ones for the local character's own DTO
    const loadoutTalismans = resolveLoadoutTalismans(
        keepWorn
            ? talismanIdsAfterLoadout(snapshot.talismanIdMap, dataManager.getSlottedTalismans?.())
            : snapshot.talismanIdMap,
        dataManager.getCharacterTalismans?.()
    );
    if (loadoutTalismans.length > 0) dto.talismans = toSimTalismans(loadoutTalismans);
    else delete dto.talismans;

    // Ability levels come from current character (not the snapshot)
    // Use characterAbilities (all learned) not combatUnit.combatAbilities (equipped only)
    const currentAbilityLevels = {};
    for (const ability of characterData?.characterAbilities || []) {
        if (ability?.abilityHrid) {
            currentAbilityLevels[ability.abilityHrid] = ability.level || 1;
        }
    }

    const triggerMap = {
        ...(snapshot.abilityCombatTriggersMap || {}),
        ...(snapshot.consumableCombatTriggersMap || {}),
    };

    const buildTriggers = (hrid) => {
        const rawTriggers = triggerMap[hrid];
        if (!Array.isArray(rawTriggers)) return null;
        return rawTriggers.map((t) => ({
            dependencyHrid: t.dependencyHrid,
            conditionHrid: t.conditionHrid,
            comparatorHrid: t.comparatorHrid,
            value: t.value || 0,
        }));
    };

    // Build abilities array (5 slots: 0=special, 1-4=normal)
    dto.abilities = [null, null, null, null, null];
    let normalAbilityIndex = 1;
    for (const ab of snapshot.abilities || []) {
        if (!ab.abilityHrid) continue;
        const isSpecial = abilityDetailMap[ab.abilityHrid]?.isSpecialAbility || false;
        const abilityDTO = {
            hrid: ab.abilityHrid,
            level: currentAbilityLevels[ab.abilityHrid] || 1,
            triggers: buildTriggers(ab.abilityHrid),
        };
        if (isSpecial) {
            dto.abilities[0] = abilityDTO;
        } else if (normalAbilityIndex < 5) {
            dto.abilities[normalAbilityIndex++] = abilityDTO;
        }
    }

    // Convert food (3 slots)
    dto.food = [];
    for (let i = 0; i < 3; i++) {
        const foodItem = snapshot.food?.[i];
        if (foodItem?.itemHrid) {
            dto.food.push({ hrid: foodItem.itemHrid, triggers: buildTriggers(foodItem.itemHrid) });
        } else {
            dto.food.push(null);
        }
    }

    // Convert drinks (3 slots)
    dto.drinks = [];
    for (let i = 0; i < 3; i++) {
        const drinkItem = snapshot.drinks?.[i];
        if (drinkItem?.itemHrid) {
            dto.drinks.push({ hrid: drinkItem.itemHrid, triggers: buildTriggers(drinkItem.itemHrid) });
        } else {
            dto.drinks.push(null);
        }
    }

    return true;
}

/**
 * The kill-time loot buckets a result recorded for one player and monster:
 * `[{ kills, dropRateMultiplier, rareFindMultiplier, combatDropQuantity }]`,
 * or null when the result has none (a result from before they were recorded,
 * or a synthetic one) and the end-of-run multipliers are all there is.
 * @param {Object|undefined} buckets - `lootStates[player][monster]`
 * @returns {Array<Object>|null} The buckets
 */
function lootBuckets(buckets) {
    if (!buckets || typeof buckets !== 'object') return null;
    const out = [];
    for (const [key, kills] of Object.entries(buckets)) {
        // A whole run's buckets are never below zero; one time chunk's can be (a revive took back a kill landed in
        // an earlier chunk), and that -1 is part of the chunk's value
        if (!kills) continue;
        const [dr, rf, qty] = key.split('|').map(Number);
        out.push({
            kills,
            dropRateMultiplier: 1 + (dr || 0) || 1,
            rareFindMultiplier: 1 + (rf || 0) || 1,
            combatDropQuantity: qty || 0,
        });
    }
    return out.length > 0 ? out : null;
}

/**
 * Calculate expected drops from simulation results for a specific player.
 * Uses deterministic expected-value math (no RNG rolls).
 *
 * Each kill is valued at the drop rate, rare find and drop quantity the
 * player held when it landed (`simResult.lootStates`), and each dungeon
 * completion at the drop quantity held then (`simResult.dungeonQtyStates`):
 * consumable buffs come and go mid-run, and the end-of-run state misprices
 * every kill a lapsed buff covered. A result without those histograms is
 * valued at its end-of-run multipliers, as before.
 * @param {Object} simResult - SimResult from the engine
 * @param {Object} gameData - Game data maps
 * @param {string} [playerHrid='player1'] - Which player's drop multipliers to use
 * @returns {Map<string, number>} itemHrid → expected total drop count
 */
export function calculateExpectedDrops(simResult, gameData, playerHrid = 'player1') {
    const combatMonsterDetailMap = gameData.combatMonsterDetailMap;
    const dropRateMultiplier = simResult.dropRateMultiplier[playerHrid] || 1;
    const rareFindMultiplier = simResult.rareFindMultiplier?.[playerHrid] || 1;
    const combatDropQuantity = simResult.combatDropQuantity?.[playerHrid] || 0;
    const debuffOnLevelGap = simResult.debuffOnLevelGap?.[playerHrid] || 0;
    const numberOfPlayers = simResult.numberOfPlayers || 1;
    const difficultyTier = simResult.difficultyTier || 0;

    const totalDropMap = new Map();

    if (simResult.isDungeon) {
        // Dungeons: only completion rewards, no per-monster drops
        if (simResult.dungeonsCompleted > 0) {
            const zoneHrid = simResult.zoneName;
            const actionDetailMap = gameData.actionDetailMap || {};
            const actionDetail = actionDetailMap[zoneHrid];
            const rewardDropTable = actionDetail?.combatZoneInfo?.dungeonInfo?.rewardDropTable;

            if (rewardDropTable) {
                // Through the shared helper rather than a second copy of the
                // split: `chestsPerCompletion` is what the live chest-luck
                // reading measures a player against, and the two used to
                // disagree by the whole of the level-gap term - up to 10x for
                // a gapped player, who would be told one thing by the panel
                // and another by the sim.
                //
                // That the gap applies to a dungeon's chests at all, and at
                // this size, is an **assumption, not a measured rule**: the
                // Game Guide puts the penalty on experience and drops without
                // naming the reward chest, and the header of
                // `dungeon-level-gap.js` declines to guess a chest multiplier.
                // It is shared here so that if the guess is wrong it is wrong
                // in one place, and the chest-luck panel's observed-versus-
                // modelled rate is the thing that would show it up. See
                // `docs/sim-claim-verification.md` claim 4.
                // Completions by the drop quantity held at each one; the
                // end-of-run quantity for a result that did not record them
                const qtyBuckets = Object.entries(simResult.dungeonQtyStates?.[playerHrid] || {})
                    .filter(([, count]) => count > 0)
                    .map(([qty, count]) => ({ count, qty: Number(qty) || 0 }));
                const completionBuckets =
                    qtyBuckets.length > 0
                        ? qtyBuckets
                        : [{ count: simResult.dungeonsCompleted, qty: combatDropQuantity }];
                // Guaranteed chests across every completion, each at its own quantity
                let guaranteedChests = 0;
                for (const bucket of completionBuckets) {
                    guaranteedChests +=
                        bucket.count *
                        chestsPerCompletion({
                            partySize: numberOfPlayers,
                            dropQuantity: bucket.qty,
                            levelGap: debuffOnLevelGap,
                        });
                }

                for (const drop of rewardDropTable) {
                    // Same tier scaling the client applies to `rewardDropTable`
                    // itself (`getScaledDropRate`): a fifth-per-tier multiplier
                    // on top of the flat per-tier step, not just the step alone.
                    const adjustedRate = scaledDropRate(
                        drop.dropRate,
                        drop.dropRatePerDifficultyTier,
                        difficultyTier,
                        gameData.dragonPlanetRules
                    );
                    if (adjustedRate <= 0) continue;

                    const avgCount = (drop.minCount + drop.maxCount) / 2;
                    let expected;
                    if (adjustedRate >= 1.0) {
                        expected = guaranteedChests * avgCount;
                    } else if (isRefinementChest(drop.itemHrid)) {
                        // The refinement chest below certainty rolls once per chest share, not once per
                        // completion: four were seen from one solo completion at a 33% rate (test server,
                        // 2026-11-11). The model `refinementLuck` holds the live reading to, with no jump at 1.
                        expected = guaranteedChests * adjustedRate * avgCount;
                    } else {
                        expected = simResult.dungeonsCompleted * adjustedRate * avgCount;
                    }

                    totalDropMap.set(drop.itemHrid, (totalDropMap.get(drop.itemHrid) || 0) + expected);
                }
            }
        }
    } else {
        // Regular zones: per-monster drops from kill counts
        const monsters = Object.keys(simResult.deaths).filter((hrid) => !hrid.startsWith('player'));

        for (const monsterHrid of monsters) {
            const monsterData = combatMonsterDetailMap[monsterHrid];
            if (!monsterData) continue;

            const killCount = simResult.deaths[monsterHrid];
            // Kills by the loot stats held when each landed; one bucket at the
            // end-of-run multipliers for a result that did not record them
            const buckets = lootBuckets(simResult.lootStates?.[playerHrid]?.[monsterHrid]) || [
                { kills: killCount, dropRateMultiplier, rareFindMultiplier, combatDropQuantity },
            ];

            // Regular drops
            if (monsterData.dropTable) {
                for (const drop of monsterData.dropTable) {
                    if (drop.minDifficultyTier > difficultyTier) continue;

                    const tieredRate = scaledDropRate(
                        drop.dropRate,
                        drop.dropRatePerDifficultyTier,
                        difficultyTier,
                        gameData.dragonPlanetRules
                    );
                    const avgCount = (drop.minCount + drop.maxCount) / 2;
                    // Capped per bucket: a buffed stretch past certainty pays
                    // certainty, not the excess spread over the unbuffed kills
                    for (const bucket of buckets) {
                        const adjustedRate = Math.min(1.0, tieredRate * bucket.dropRateMultiplier);
                        if (adjustedRate <= 0) continue;
                        const expected =
                            (bucket.kills *
                                adjustedRate *
                                avgCount *
                                (1 + debuffOnLevelGap) *
                                (1 + bucket.combatDropQuantity)) /
                            numberOfPlayers;

                        totalDropMap.set(drop.itemHrid, (totalDropMap.get(drop.itemHrid) || 0) + expected);
                    }
                }
            }

            // Rare drops
            if (monsterData.rareDropTable) {
                for (const drop of monsterData.rareDropTable) {
                    if (drop.minDifficultyTier > difficultyTier) continue;

                    // Unlike the regular-drop path above, a rare drop's rate does
                    // not move with tier: the monster tooltip renders
                    // `rareDropTable` entries at their raw `dropRate`, with no
                    // call through the client's tier-scaling function at all.
                    // Only the tier *gate* above (`minDifficultyTier`) applies.
                    //
                    // Capped at certainty, the same way the regular-drop path
                    // above and `effectiveDropRate` in combat-drop-model.js
                    // both cap. A drop rate is the chance of one Bernoulli
                    // roll landing, so a rate past 1 does not mean "more than
                    // one drop" — it means the arithmetic ran off the end, and
                    // an uncapped rare-find build was credited drops the game
                    // cannot pay.
                    //
                    // The Guide is ambiguous about what its ceiling is on:
                    // "Combat Drop Rate: Increases the drop rate of regular
                    // items. This cannot go above 100%" could be a cap on the
                    // *stat* or on the resulting *rate*, and it says nothing at
                    // all about Combat Rare Find ("Increases rare item drop
                    // rate"). Capping the resulting rate is the convention
                    // already in force on both of the other two paths, and it
                    // is the one reading that holds whichever way the guide is
                    // meant: a probability cannot exceed certainty either way.
                    const avgCount = (drop.minCount + (drop.maxCount ?? drop.minCount)) / 2;
                    for (const bucket of buckets) {
                        const adjustedRate = Math.min(1.0, (drop.dropRate || 0) * bucket.rareFindMultiplier);
                        if (adjustedRate <= 0) continue;
                        const expected =
                            (bucket.kills *
                                adjustedRate *
                                avgCount *
                                (1 + debuffOnLevelGap) *
                                (1 + bucket.combatDropQuantity)) /
                            numberOfPlayers;

                        totalDropMap.set(drop.itemHrid, (totalDropMap.get(drop.itemHrid) || 0) + expected);
                    }
                }
            }
        }
    }

    return totalDropMap;
}

/**
 * Calculate dungeon key costs from a drop map.
 * Entry keys (1:1 with regular chests) + chest keys (1:1 with all chests).
 *
 * `getKeyPrice` prices each key — pass {@link getKeyUnitCost} (or a wrapper
 * around it) so a key is valued the way `profitCalc_keyPricingMode` says,
 * not the general buy side. The general buy side ignores the setting
 * entirely and, worse, is a *different* side than the key setting whenever
 * the two disagree (e.g. general buy on Patient bid while keys are set to
 * ask), so it was never just "close enough".
 *
 * @param {Map<string, number>} dropMap - itemHrid → expected count from calculateExpectedDrops
 * @param {Function} getKeyPrice - itemHrid → unit cost for a key; callers pass a key-pricing-aware lookup
 * @returns {Array<{itemHrid: string, name: string, count: number, unitCost: number, totalCost: number}>}
 */
export function calculateDungeonKeyCosts(dropMap, getKeyPrice) {
    const costs = [];
    if (!dropMap) return costs;

    const keyCounts = {};

    // Entry keys: 1 per regular chest
    for (const [chestHrid, count] of dropMap.entries()) {
        const entryKeyHrid = DUNGEON_CHEST_ENTRY_KEYS[chestHrid];
        if (entryKeyHrid && count > 0) {
            keyCounts[entryKeyHrid] = (keyCounts[entryKeyHrid] || 0) + count;
        }
    }

    // Chest keys: 1 per chest (regular + refinement)
    for (const [chestHrid, count] of dropMap.entries()) {
        const chestKeyHrid = DUNGEON_CHEST_CHEST_KEYS[chestHrid];
        if (chestKeyHrid && count > 0) {
            keyCounts[chestKeyHrid] = (keyCounts[chestKeyHrid] || 0) + count;
        }
    }

    for (const [keyHrid, count] of Object.entries(keyCounts)) {
        const unitCost = getKeyPrice(keyHrid);
        const keyDetails = dataManager.getItemDetails(keyHrid);
        costs.push({
            itemHrid: keyHrid,
            name: keyDetails?.name || keyHrid.split('/').pop(),
            count,
            unitCost,
            totalCost: count * unitCost,
        });
    }

    return costs.sort((a, b) => b.totalCost - a.totalCost);
}

/**
 * Get the buy price for an item based on the global pricing mode.
 * Routes through {@link getItemPrice} so custom price overrides, the
 * empty-book value-map fallback and the patient +1 tick all apply the same
 * way they do everywhere else profit is priced.
 * @param {string} itemHrid - Item HRID
 * @returns {number}
 */
function getBuyPrice(itemHrid) {
    if (!itemHrid) return 0;
    return getItemPrice(itemHrid, { context: 'profit', side: 'buy' }) ?? 0;
}

/**
 * A drop's market sell value net of the sale tax.
 *
 * The sim reports what drops are worth, and selling on the market is taxed — so
 * a drop is worth its sell price *after* tax, not gross (which is what the sim
 * used to report, so the 8/13 rise to 5% never moved it). Coin is not sold and
 * is left whole; cowbell bags carry their own higher rate. A non-positive gross
 * passes straight through, so a caller's expected-value fallback still runs on
 * zero — and that fallback value must not be re-taxed here, since it is already
 * net.
 *
 * @param {string} itemHrid - The dropped item
 * @param {number} grossValue - The gross market sell price
 * @param {number|null} [saleTaxRate] - The market tax of the player the drop is priced for, when that is not
 *   the live character (whose Iron Cow status `calculatePriceAfterTax` reads): 0 for an Iron Cow, which sells
 *   nothing on the market, cowbell bags included. Omitted or null, the live character's
 * @returns {number} The value after sale tax
 */
export function taxedDropValue(itemHrid, grossValue, saleTaxRate = null) {
    if (!(grossValue > 0) || itemHrid === '/items/coin') return grossValue;
    if (Number.isFinite(saleTaxRate)) {
        if (saleTaxRate === 0) return grossValue;
        return floorPriceAfterTax(grossValue, itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : saleTaxRate);
    }
    const taxRate = itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
    return calculatePriceAfterTax(grossValue, taxRate);
}

/**
 * What one unit of a drop is worth to the sim: its sell price net of the sale
 * tax, or the expected value of opening it when it has no price.
 *
 * A sell side the book does not have, filled from the game's value map (`estimated`), is not a price here: the
 * drop is left unpriced and named, as the loot log and the Item Finder refuse that estimate too. The map follows
 * the book, so one lone order on a thin book sets it: on the test server a 607.5M bid on Blueberry with no ask
 * valued every Blueberry at 672.5M, and a skunk zone at about 200B/h (#1302).
 * @param {string} itemHrid - The dropped item
 * @param {number|null} [saleTaxRate] - See {@link taxedDropValue}
 * @returns {{priced: boolean, unitValue: number, floor: boolean, partial: boolean}} `priced` is false only when
 *   nothing priced it; a price of 0 (e.g. a custom override) is a price. `floor` marks a container valued on
 *   its real-priced contents alone because others were priced from the value map: a lower bound. `partial` marks one
 *   whose value is whole but for contents nothing prices (an untradable cape in a dungeon chest): a lower bound too,
 *   but a steady one, so a gain measured on it is still a gain
 */
export function dropUnitValue(itemHrid, saleTaxRate = null) {
    if (itemHrid === '/items/coin') return { priced: true, unitValue: 1 };
    const info = getItemPriceInfo(itemHrid, { context: 'profit', side: 'sell' });
    const sellPrice = info?.estimated ? null : (info?.price ?? null);
    const priced = sellPrice != null;
    let unitValue = taxedDropValue(itemHrid, sellPrice ?? 0, saleTaxRate);
    let floor = false;
    let partial = false;
    if (unitValue === 0) {
        // The EV fallback already nets the sale tax (see expected-value-calculator),
        // so it is taken as-is — at the given rate when there is one.
        const evc = expectedValueCalculator() || bundledExpectedValueCalculator;
        // Another player's tax rate: value the contents at it (the shared cache holds the live
        // character's figure, so it is not read)
        const hasRate = Number.isFinite(saleTaxRate);
        const resolved = evc.resolveContainerValue(
            itemHrid,
            hasRate ? { path: new Set(), truncated: false, saleTaxRate } : null
        );
        if (resolved && resolved.value > 0) {
            unitValue = resolved.value;
            // A container whose contents include a price read only from the game's value map is a guess, as
            // such a drop's own price is: it is valued on its real-priced contents alone and flagged a floor
            if (resolved.estimatedCount > 0) {
                unitValue = evc.calculateFirmContainerValue(itemHrid, hasRate ? saleTaxRate : null) || 0;
                floor = true;
            }
            // A content nothing prices at all counts as 0 in the figure, as Combat Statistics and the Dungeon
            // ROI board count the same chest
            partial = !floor && resolved.missingCount > 0;
        }
    }
    return { priced, unitValue, floor, partial };
}

/**
 * A consumable's unit cost as `calculateSimRevenue` holds it.
 * @param {string} itemHrid - Food or drink
 * @returns {{unitCost: number, priced: boolean, estimated: boolean}} `estimated`: priced from the game's official
 *   market value because the order book is empty, not from a quote. Held with the price, so a cached cost keeps it
 */
function consumableUnitCost(itemHrid) {
    const info = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy' });
    return {
        unitCost: getBuyPrice(itemHrid),
        // A custom price of 0 is a price, not a missing one
        priced: getItemPrice(itemHrid, { context: 'profit', side: 'buy' }) != null,
        estimated: info?.price != null && info.estimated === true,
    };
}

/**
 * Every item a fight in this zone can drop: each spawn's and boss's regular and rare drop tables, or a
 * dungeon's reward table. What a sim result's drops are drawn from, whichever monsters it happened to kill.
 * @param {Object} gameData - Game data payload
 * @param {string} zoneHrid - Combat zone
 * @returns {Set<string>} Item HRIDs
 */
function zoneDropItems(gameData, zoneHrid) {
    const items = new Set();
    const zone = gameData?.actionDetailMap?.[zoneHrid]?.combatZoneInfo;
    if (!zone) return items;
    for (const drop of zone.dungeonInfo?.rewardDropTable || []) if (drop?.itemHrid) items.add(drop.itemHrid);
    const fight = zone.fightInfo || {};
    const spawns = [...(fight.randomSpawnInfo?.spawns || []), ...(fight.bossSpawns || [])];
    for (const spawn of spawns) {
        const monster = gameData.combatMonsterDetailMap?.[spawn?.combatMonsterHrid];
        for (const drop of [...(monster?.dropTable || []), ...(monster?.rareDropTable || [])]) {
            if (drop?.itemHrid) items.add(drop.itemHrid);
        }
    }
    return items;
}

/**
 * Fill a `calculateSimRevenue` price cache, now, with every price an analysis of this zone can read: each
 * drop the zone can yield, the keys its chests take, and the consumables named. The cache is otherwise
 * filled lazily, as each result is valued, so an item first seen in a candidate (an added coffee, a drop the
 * baseline never rolled) was priced when that candidate finished, and a price change after the baseline read
 * as that candidate's profit change. Entries already held are kept; an item nothing prices is held as
 * unpriced, exactly as the lazy read would have held it.
 * @param {Map} priceCache - The cache to fill
 * @param {Object} gameData - Game data payload
 * @param {Object} options
 * @param {string} options.zoneHrid - Combat zone the analysis fights in
 * @param {Iterable<string>} [options.consumableHrids] - Food and drinks any run of the analysis may use
 * @param {number|null} [options.saleTaxRate] - The analysed player's sale tax when not the live character: drops
 *   are held under the `drop@<rate>|` keys `calculateSimRevenue` reads for that rate, not the live `drop|` ones
 * @returns {Map} The same cache
 */
export function seedSimPriceCache(
    priceCache,
    gameData,
    { zoneHrid, consumableHrids = [], saleTaxRate: rate = null } = {}
) {
    const saleTaxRate = Number.isFinite(rate) ? rate : null;
    const dropKey = saleTaxRate == null ? 'drop|' : `drop@${saleTaxRate}|`;
    if (!(priceCache instanceof Map)) return priceCache;
    const hold = (key, read) => {
        if (!priceCache.has(key)) priceCache.set(key, read());
    };
    for (const itemHrid of zoneDropItems(gameData, zoneHrid)) {
        hold(`${dropKey}${itemHrid}`, () => dropUnitValue(itemHrid, saleTaxRate));
        for (const keyHrid of [DUNGEON_CHEST_ENTRY_KEYS[itemHrid], DUNGEON_CHEST_CHEST_KEYS[itemHrid]]) {
            if (keyHrid) {
                hold(`key|${keyHrid}`, () => getKeyCostInfo(keyHrid).unitCost);
                hold(`keyEstimated|${keyHrid}`, () => getKeyCostInfo(keyHrid).estimated);
            }
        }
    }
    for (const itemHrid of consumableHrids) {
        if (itemHrid) hold(`buy|${itemHrid}`, () => consumableUnitCost(itemHrid));
    }
    return priceCache;
}

/**
 * Calculate revenue and costs from a sim result.
 * Respects the user's profitCalc_pricingMode setting. `costPerHour` covers consumables and, in a
 * dungeon, the entry and chest keys the runs consume.
 * @param {Object} simResult - SimResult from runSimulation()
 * @param {Object} gameData - Game data payload from buildGameDataPayload()
 * @param {string} playerHrid - Player HRID to read drop multipliers and consumables for
 * @param {number} hours - Number of hours simulated
 * @param {Object} [options]
 * @param {Map} [options.priceCache] - Holds every price this reads, the first time it is read, and
 *   answers later reads from it. A caller that values many results against each other passes one
 *   Map for all of them, so a market update, a custom-price edit or a pricing-setting change partway
 *   through cannot read as a difference between them (the trigger optimizer does).
 * @param {number|null} [options.saleTaxRate] - The market tax of the player priced, when that is not the live
 *   character (`saleTaxRateOf` in upgrade-advisor.js): drops are taxed at it instead of the live character's
 *   rate. Prices themselves (including an Iron Cow's off-market valuation) still follow the live character
 * @returns {{ revenuePerHour: number, costPerHour: number, keyCostPerHour: number, netPerHour: number,
 *             dropEntries: Array, consumableEntries: Array, unpricedDrops: string[], partialDrops: string[],
 *             unpricedConsumables: string[], unpricedKeys: string[], estimatedConsumables: string[],
 *             estimatedRates: Object, estimatedCosts: Object }} `estimatedConsumables` names the consumables
 *             priced from the game's market value (an empty book), with how many a run uses per hour in
 *             `estimatedRates` and what they cost per hour in `estimatedCosts`. `unpricedDrops`,
 *             `unpricedConsumables` and `unpricedKeys` (dungeon keys) name the items nothing could
 *             price — they are counted at zero in the totals, so a drop total that has any is a
 *             floor and a cost total that has any is a lower bound on the cost. `partialDrops` names the
 *             chests counted at their value with some content nothing prices left out: for marking a shown
 *             total as a floor, apart from `unpricedDrops` because the optimizers refuse to rank on those
 *             and most dungeon chests hold an untradable item
 */
export function calculateSimRevenue(simResult, gameData, playerHrid, hours, options = {}) {
    const cache = options.priceCache instanceof Map ? options.priceCache : null;
    const saleTaxRate = Number.isFinite(options.saleTaxRate) ? options.saleTaxRate : null;
    const dropKey = saleTaxRate == null ? 'drop|' : `drop@${saleTaxRate}|`;
    const held = (key, read) => {
        if (!cache) return read();
        if (!cache.has(key)) cache.set(key, read());
        return cache.get(key);
    };

    let revenuePerHour = 0;
    const dropEntries = [];
    const unpricedDrops = [];
    const partialDrops = [];

    const dropMap = calculateExpectedDrops(simResult, gameData, playerHrid);
    for (const [itemHrid, total] of dropMap.entries()) {
        // Zero is skipped; below zero only happens in one time chunk of a run (a revive undoing a kill from an
        // earlier chunk) and is counted, so a run's chunks add up to the run
        if (total === 0) continue;
        // The finished per-unit value is what is held, so the sale tax is held with the price
        const { priced, unitValue, floor, partial } = held(`${dropKey}${itemHrid}`, () =>
            dropUnitValue(itemHrid, saleTaxRate)
        );
        const perHour = (total / hours) * unitValue;
        revenuePerHour += perHour;
        if (unitValue > 0 || priced) {
            // The run's own data names it first: a test-server-rules run can meet an item live has never seen
            const itemName =
                gameData?.itemDetailMap?.[itemHrid]?.name ||
                dataManager.getItemDetails(itemHrid)?.name ||
                itemHrid.split('/').pop();
            // itemHrid rides along so display surfaces can bound the quoted
            // pace by the item's observed trade volume
            dropEntries.push({ itemHrid, name: itemName, countPerHour: total / hours, unitValue, totalValue: perHour });
            // Still a row, at its firm value, but the revenue is a floor
            if (floor) unpricedDrops.push(itemHrid);
            else if (partial) partialDrops.push(itemHrid);
        } else {
            unpricedDrops.push(itemHrid);
        }
    }
    dropEntries.sort((a, b) => b.totalValue - a.totalValue);

    let costPerHour = 0;
    const consumableEntries = [];
    const unpricedConsumables = [];
    // How much of each unpriced expense a run spends per hour: a candidate that eats more of an item the baseline
    // also left unpriced is understating its cost by more than the baseline did
    const unpricedRates = {};
    // Consumables priced from the official market value (an empty book): a figure, but an estimate, not a quote
    const estimatedConsumables = [];
    const estimatedRates = {};
    const estimatedCosts = {};
    const consumablesUsed = simResult.consumablesUsed?.[playerHrid] || {};
    for (const [itemHrid, count] of Object.entries(consumablesUsed)) {
        const { unitCost, priced, estimated } = held(`buy|${itemHrid}`, () => consumableUnitCost(itemHrid));
        const perHour = (count / hours) * unitCost;
        costPerHour += perHour;
        if (estimated && count > 0) {
            estimatedConsumables.push(itemHrid);
            estimatedRates[itemHrid] = count / hours;
            estimatedCosts[itemHrid] = perHour;
        }
        if (unitCost > 0 || priced) {
            // The run's own data names it first: a test-server-rules run can meet an item live has never seen
            const itemName =
                gameData?.itemDetailMap?.[itemHrid]?.name ||
                dataManager.getItemDetails(itemHrid)?.name ||
                itemHrid.split('/').pop();
            consumableEntries.push({ name: itemName, countPerHour: count / hours, unitCost, totalCost: perHour });
        } else if (count > 0) {
            unpricedConsumables.push(itemHrid);
            unpricedRates[itemHrid] = count / hours;
        }
    }

    // Dungeon keys are a cost of running the dungeon, and every caller of this
    // function was reading a net figure that left them out: the all-zones table
    // ranked dungeons against zones on revenue that had not paid for entry, the
    // upgrade advisor priced a faster clear without the keys the extra runs eat,
    // and the task profit display did the same. The Results detail view is the
    // only place that ever added them, and it computes its own figure from the
    // same helper rather than reading this one, so nothing double-counts.
    let keyCostPerHour = 0;
    const unpricedKeys = [];
    if (simResult.isDungeon) {
        // A key's unit cost under `profitCalc_keyPricingMode`. One nothing can price counts as 0, the
        // same as an unpriced consumable or drop, rather than turning the dungeon's cost into NaN, and is
        // named in `unpricedKeys`
        const keyPrice = (keyHrid) => {
            const unitCost = held(`key|${keyHrid}`, () => getKeyCostInfo(keyHrid).unitCost);
            if (unitCost == null) unpricedKeys.push(keyHrid);
            return unitCost ?? 0;
        };
        for (const key of calculateDungeonKeyCosts(dropMap, keyPrice)) {
            keyCostPerHour += key.totalCost / hours;
            if (unpricedKeys.includes(key.itemHrid)) unpricedRates[key.itemHrid] = key.count / hours;
            // A key costed from materials priced from the game's value map is an estimated running cost, named
            // beside the estimated drinks so every mark and comparison of them covers it
            else if (
                key.count > 0 &&
                held(`keyEstimated|${key.itemHrid}`, () => getKeyCostInfo(key.itemHrid).estimated)
            ) {
                estimatedConsumables.push(key.itemHrid);
                estimatedRates[key.itemHrid] = key.count / hours;
                estimatedCosts[key.itemHrid] = key.totalCost / hours;
            }
        }
        costPerHour += keyCostPerHour;
    }

    return {
        revenuePerHour,
        costPerHour,
        keyCostPerHour,
        netPerHour: revenuePerHour - costPerHour,
        dropEntries,
        consumableEntries,
        unpricedDrops,
        partialDrops,
        unpricedConsumables,
        unpricedKeys,
        unpricedRates,
        estimatedConsumables,
        estimatedRates,
        estimatedCosts,
    };
}

/**
 * Find all zone×tier combinations that drop the specified item.
 * Checks regular zone monster drop tables and dungeon reward drop tables.
 * @param {string} itemHrid - e.g. '/items/soul_hunter_crossbow'
 * @param {Object} gameData - Game data payload from buildGameDataPayload()
 * @returns {Array<{zoneHrid: string, difficultyTier: number, name: string}>} Sorted by sortIndex then tier
 */
export function getZonesThatDropItem(itemHrid, gameData) {
    // The discovery itself lives in drop-sources.js, so the item finder (market bundle) lists the same
    // zones and tiers Seek simulates without loading the simulator
    return zonesDroppingItem(itemHrid, gameData);
}
