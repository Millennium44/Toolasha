/**
 * Export adapters for the Metz combat simulator.
 * Metz accepts the existing combat export fields in a character array, plus optional
 * skilling and owned-inventory blocks used by its optimizer.
 *
 * Also sent, each only where the game has delivered it, under the names Metz's importer reads
 * (`server/zoneImport.mjs` on the site): `totalLevel`; `skilling.enhancing` with `shrines` and
 * `communityBuffs` as levels and `drinks` as item hrids; `testServer.loginTalismans`, the
 * character's own combat talismans; `skillExperience`, each combat skill's total XP; `hasMooPass`; and
 * `loadouts[].groupCombat`, the loadout fought with in a party.
 */

import dataManager from '../../core/data-manager.js';
import {
    getCharacterData,
    getClientData,
    getBattleData,
    getProfileList,
    constructSelfPlayer,
    constructPartyPlayer,
} from './combat-sim-export.js';
import {
    formatProfileAge,
    profileAgeMs,
    sharedProfileStatus,
    sharedProfileWarning,
} from '../../utils/shared-profile-status.js';
import { gmGetValue } from '../../utils/gm-traffic.js';
import { buildMetzLoadouts, getMetzLoadouts, markGroupLoadout } from './combat-sim-loadouts-metz.js';
import { getPartyLoadout } from './combat-sim-party-loadouts-metz.js';
import { COMBAT_TALISMAN_TYPE } from '../../utils/talisman-bonuses.js';

const ENHANCING_TOOL_LOCATION = '/item_locations/enhancing_tool';
const ALCHEMY_TOOL_LOCATION = '/item_locations/alchemy_tool';
const TOOL_LOCATION_PATTERN = /_tool$/;
const INVENTORY_LOCATION = '/item_locations/inventory';
// The gear stats Metz's Enhancing tab reads that a piece can be picked for
const SPEED_GEAR_STATS = [
    'enhancingSpeed',
    'skillingSpeed',
    'enhancingSuccess',
    'enhancingExperience',
    'skillingExperience',
    'drinkConcentration',
];
const ENHANCING_ACTION_TYPE = '/action_types/enhancing';
const SKILLING_SHRINES = { tempo: '/guild_buffs/tempo_skilling', scholar: '/guild_buffs/scholar_skilling' };
const COMMUNITY_BUFFS = {
    enhancingSpeed: '/community_buff_types/enhancing_speed',
    experience: '/community_buff_types/experience',
};
const TOTAL_LEVEL_SKILL = '/skills/total_level';
const SKILL_HRIDS = [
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
    'stamina',
    'intelligence',
    'attack',
    'melee',
    'defense',
    'ranged',
    'magic',
].map((name) => `/skills/${name}`);
// The combat skills, under the names the importer's `skillExperience` reader takes
const EXPERIENCE_SKILLS = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
const COMBAT_CHARM_HRID = /_(attack|defense|intelligence|stamina|magic|ranged|melee)_charm$/;

function sameCharacterId(left, right) {
    return left != null && right != null && String(left) === String(right);
}

/**
 * When the game tab wrote the bridged character snapshot, as an ISO string.
 * The snapshot can be hours or days old when the simulator tab is reloaded, and the owned
 * inventory is only as current as that write.
 * @returns {string|null} ISO timestamp, or null when no readable stamp exists
 */
function bridgedSnapshotTime() {
    if (typeof GM_getValue === 'undefined') return null;
    try {
        const writtenAt = JSON.parse(gmGetValue('toolasha_init_character_data_meta', null) || 'null')?.writtenAt;
        return typeof writtenAt === 'number' && Number.isFinite(writtenAt) ? new Date(writtenAt).toISOString() : null;
    } catch {
        return null;
    }
}

function dropBlankSlots(slots, hridField) {
    return (slots || []).filter((slot) => slot?.[hridField]);
}

function extractToolsFromEquipment(equipment) {
    const rest = [];
    let enhancingTool = null;
    let alchemyTool = null;

    for (const item of equipment || []) {
        if (item.itemLocationHrid === ENHANCING_TOOL_LOCATION) {
            enhancingTool = { itemHrid: item.itemHrid, enhancementLevel: item.enhancementLevel || 0 };
        } else if (item.itemLocationHrid === ALCHEMY_TOOL_LOCATION) {
            alchemyTool = { itemHrid: item.itemHrid, enhancementLevel: item.enhancementLevel || 0 };
        } else if (TOOL_LOCATION_PATTERN.test(item.itemLocationHrid || '')) {
            // Every other skilling tool carries no combat stats and has no home in player.equipment.
            continue;
        } else {
            rest.push(item);
        }
    }
    return { equipment: rest, enhancingTool, alchemyTool };
}

function extractSkillLevels(skills) {
    let enhancingLevel = null;
    let alchemyLevel = null;
    for (const skill of skills || []) {
        if (skill?.skillHrid === '/skills/enhancing') enhancingLevel = skill.level;
        if (skill?.skillHrid === '/skills/alchemy') alchemyLevel = skill.level;
    }
    return { enhancingLevel, alchemyLevel };
}

/**
 * The game's own total_level row, else the sum of every skill. A list missing a skill gives no total.
 * @param {Array<Object>|undefined} skills - characterSkills-shaped array
 * @returns {number|null}
 */
function buildTotalLevel(skills) {
    const levels = new Map((skills || []).map((skill) => [skill?.skillHrid, Number(skill?.level)]));
    if (levels.get(TOTAL_LEVEL_SKILL) > 0) return Math.floor(levels.get(TOTAL_LEVEL_SKILL));
    if (!SKILL_HRIDS.every((hrid) => levels.get(hrid) > 0)) return null;
    return SKILL_HRIDS.reduce((sum, hrid) => sum + Math.floor(levels.get(hrid)), 0);
}

/**
 * Each combat skill's total XP. A skill with no reading is left out, since the importer would take a
 * null or an empty string as 0.
 * @param {Array<Object>|undefined} skills - characterSkills-shaped array
 * @returns {Object<string, number>|null}
 */
function buildSkillExperience(skills) {
    const out = {};
    for (const name of EXPERIENCE_SKILLS) {
        const experience = (skills || []).find((skill) => skill?.skillHrid === `/skills/${name}`)?.experience;
        if (Number.isFinite(experience) && experience > 0) out[name] = experience;
    }
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * The loadout a party slot names, or null: not in a party, none selected (0), or the slot map does not
 * say (the game empties it for a whole dungeon).
 */
function partySlotLoadoutId(characterObj, characterId) {
    const partyInfo = characterObj?.partyInfo;
    if (partyInfo?.party?.status === 'disbanded') return null;
    const slot = Object.values(partyInfo?.partySlotMap || {}).find((entry) =>
        sameCharacterId(entry?.characterID, characterId)
    );
    return slot?.characterLoadoutID || null;
}

/**
 * Skilling shrine levels. An empty map is not a reading (as in the combat export), so it gives nothing; a
 * map with rows and no row for a shrine says that shrine is at level 0. Both keys go together, since
 * Metz reads a missing one as 0.
 * @param {Object|null|undefined} buffMap - buffHrid to `{level}` (own data) or to a number (a profile)
 * @returns {{tempo: number, scholar: number}|null}
 */
function buildSkillingShrines(buffMap) {
    if (!buffMap || typeof buffMap !== 'object' || Object.keys(buffMap).length === 0) return null;
    return Object.fromEntries(
        Object.entries(SKILLING_SHRINES).map(([name, hrid]) => {
            const entry = buffMap[hrid];
            return [name, Math.max(0, Math.floor(Number(entry?.level ?? entry) || 0))];
        })
    );
}

/**
 * The community buff levels, from your own character data. A buff not listed, or past its expiry, is not
 * running. In a bridged snapshot an expired buff may have been renewed since, so nothing is said then.
 * @param {Array<Object>|undefined} buffs - `communityBuffs`
 * @param {boolean} live - Whether the list is this page's own, not the simulator page's snapshot
 * @returns {{enhancingSpeed: number, experience: number}|null}
 */
function buildCommunityBuffs(buffs, live) {
    if (!Array.isArray(buffs)) return null;
    const levels = {};
    for (const [name, hrid] of Object.entries(COMMUNITY_BUFFS)) {
        const buff = buffs.find((entry) => entry?.hrid === hrid);
        const expired = buff?.expireTime ? Date.parse(buff.expireTime) < Date.now() : false;
        if (expired && !live) return null;
        levels[name] = buff && !expired ? Number(buff.level) || 0 : 0;
    }
    return levels;
}

/**
 * Your own `skilling.enhancing`: skilling shrines, community buffs and the Enhancing drink slots. Each
 * part is left out when the game has not delivered it.
 * @param {Object} characterObj
 * @param {boolean} live - Read the fresher copies dataManager keeps beside `characterData`
 * @returns {Object|null}
 */
function buildSelfEnhancing(characterObj, live) {
    const shrineMap = (live ? dataManager.characterGuildBuffMap : null) ?? characterObj.characterGuildBuffMap;
    const shrines = buildSkillingShrines(shrineMap);
    const communityBuffs = buildCommunityBuffs(characterObj.communityBuffs, live);
    const drinkSlots = live
        ? dataManager.actionTypeDrinkSlotsMap?.get(ENHANCING_ACTION_TYPE)
        : characterObj.actionTypeDrinkSlotsMap?.[ENHANCING_ACTION_TYPE];
    const block = {
        ...(shrines && { shrines }),
        ...(communityBuffs && { communityBuffs }),
        ...(Array.isArray(drinkSlots) && { drinks: drinkSlots.map((slot) => slot?.itemHrid).filter(Boolean) }),
    };
    return Object.keys(block).length > 0 ? block : null;
}

/**
 * A teammate's `skilling.enhancing`: the shrine levels their own profile carries, and the community
 * buffs, which are the same for everyone on the server.
 * @param {Object} profile - A `profile_list` entry
 * @param {Object|null} communityBuffs - From buildCommunityBuffs
 * @returns {Object|null}
 */
function buildTeammateEnhancing(profile, communityBuffs) {
    const own = profile.profile?.characterGuildBuffMap;
    const shrines = buildSkillingShrines(own && Object.keys(own).length > 0 ? own : profile.profile?.guildBuffLevelMap);
    const block = { ...(shrines && { shrines }), ...(communityBuffs && { communityBuffs }) };
    return Object.keys(block).length > 0 ? block : null;
}

/**
 * Every combat talisman you own, slotted or not, with the id Metz keys them by. Other types have no
 * lines the combat simulator reads.
 * @param {Array<Object>|undefined} talismans - `characterTalismans`
 * @returns {Array<Object>}
 */
function ownedCombatTalismans(talismans) {
    return (Array.isArray(talismans) ? talismans : [])
        .filter((t) => t?.talismanTypeHrid === COMBAT_TALISMAN_TYPE && t.id != null && Array.isArray(t.modifiers))
        .map((t) => ({
            id: t.id,
            talismanTypeHrid: t.talismanTypeHrid,
            slotIndex: t.slotIndex,
            modifiers: t.modifiers
                .filter((m) => m && typeof m.hrid === 'string' && Number.isFinite(m.grade))
                .map((m) => ({ hrid: m.hrid, grade: m.grade })),
        }));
}

function buildSkillingBlock({ skills, equipment, speedGear, enhancing }) {
    const { equipment: strippedEquipment, enhancingTool, alchemyTool } = extractToolsFromEquipment(equipment);
    const { enhancingLevel, alchemyLevel } = extractSkillLevels(skills);
    const hasSkilling =
        enhancingLevel != null ||
        alchemyLevel != null ||
        enhancingTool ||
        alchemyTool ||
        speedGear?.length > 0 ||
        Boolean(enhancing);

    return {
        equipment: strippedEquipment,
        skilling: hasSkilling
            ? {
                  ...(enhancingLevel != null && { enhancingLevel }),
                  ...(alchemyLevel != null && { alchemyLevel }),
                  enhancingTool,
                  alchemyTool,
                  speedGear: speedGear || [],
                  ...(enhancing && { enhancing }),
              }
            : null,
    };
}

function hasSpeedStat(equipmentDetail) {
    const stats = equipmentDetail?.noncombatStats || {};
    return SPEED_GEAR_STATS.some((stat) => (stats[stat] || 0) > 0);
}

/**
 * Items with a stat the Enhancing tab reads, from worn gear plus (for self) the inventory, matching what Metz's
 * enhancement-cost formula reads. One row per item hrid, keeping the highest enhancement level seen:
 * the same item can be worn and also spare in the bag, and Metz wants it once. Distinct hrids (a
 * cape and its refined version) are never collapsed together.
 * @param {Array<Object>} wornItems - Worn rows (any shape carrying itemHrid and enhancementLevel)
 * @param {Array<Object>} inventoryItems - Inventory rows; only the bag location with a positive count
 * @param {Object} itemDetailMap
 * @returns {Array<{itemHrid: string, enhancementLevel: number}>}
 */
function buildSpeedGear(wornItems, inventoryItems, itemDetailMap) {
    const bestLevelByHrid = new Map();
    const consider = (item) => {
        if (!item?.itemHrid || !hasSpeedStat(itemDetailMap?.[item.itemHrid]?.equipmentDetail)) return;
        const level = Number(item.enhancementLevel) || 0;
        const best = bestLevelByHrid.get(item.itemHrid);
        if (best === undefined || level > best) bestLevelByHrid.set(item.itemHrid, level);
    };
    for (const item of wornItems || []) consider(item);
    for (const item of inventoryItems || []) {
        if (item?.itemLocationHrid === INVENTORY_LOCATION && Number(item.count) > 0) consider(item);
    }
    return Array.from(bestLevelByHrid, ([itemHrid, enhancementLevel]) => ({ itemHrid, enhancementLevel }));
}

/**
 * Whether MooPass is active, from the server-resolved expiry rather than the live buff list, which
 * can be empty while MooPass is still running. Falls back to the buff list only when no expiry is known.
 * @param {number|string|null|undefined} expireTime - ms epoch or ISO string
 * @param {Array|null|undefined} buffs
 * @returns {boolean}
 */
function resolveHasMooPass(expireTime, buffs) {
    if (expireTime != null) {
        const ms = typeof expireTime === 'number' ? expireTime : Date.parse(expireTime);
        if (Number.isFinite(ms)) return ms > Date.now();
    }
    return (buffs?.length ?? 0) > 0;
}

function isCombatWearable(itemHrid, itemDetailMap) {
    const equipmentDetail = itemDetailMap?.[itemHrid]?.equipmentDetail;
    if (!equipmentDetail) return false;
    return Object.values(equipmentDetail.combatStats || {}).some(Boolean) || COMBAT_CHARM_HRID.test(itemHrid);
}

function buildOwnedBlock({ inventoryItems, itemDetailMap, characterAbilities, equippedAbilityHrids, capturedAt }) {
    const equipment = (inventoryItems || [])
        .filter(
            (item) =>
                item.itemLocationHrid === INVENTORY_LOCATION &&
                Number(item.count) > 0 &&
                isCombatWearable(item.itemHrid, itemDetailMap)
        )
        .map((item) => ({
            itemHrid: item.itemHrid,
            enhancementLevel: item.enhancementLevel || 0,
            count: item.count || 1,
            equipped: false,
        }));
    const abilities = (characterAbilities || [])
        .filter((ability) => ability?.abilityHrid && !equippedAbilityHrids.has(ability.abilityHrid))
        .map((ability) => ({ abilityHrid: ability.abilityHrid, level: ability.level || 1, equipped: false }));

    return equipment.length || abilities.length ? { ...(capturedAt && { capturedAt }), equipment, abilities } : null;
}

function equipmentIdentity(item) {
    return `${item?.itemHrid || ''}::${Number(item?.enhancementLevel) || 0}`;
}

function reconcileOwnedEquipment(character, equipped) {
    const pool = new Map();
    const add = (item, count) => {
        if (!item?.itemHrid || count <= 0) return;
        const key = equipmentIdentity(item);
        const current = pool.get(key);
        if (current) current.count += count;
        else {
            pool.set(key, {
                itemHrid: item.itemHrid,
                enhancementLevel: Number(item.enhancementLevel) || 0,
                count,
                equipped: false,
            });
        }
    };

    for (const item of character.player?.equipment || []) add(item, 1);
    for (const item of character.owned?.equipment || []) add(item, Number(item.count) || 1);

    for (const item of equipped) {
        const key = equipmentIdentity(item);
        const spare = pool.get(key);
        if (!spare) continue;
        spare.count -= 1;
        if (spare.count <= 0) pool.delete(key);
    }
    return [...pool.values()];
}

function reconcileOwnedAbilities(character, equipped) {
    const pool = new Map();
    for (const ability of [...(character.abilities || []), ...(character.owned?.abilities || [])]) {
        if (ability?.abilityHrid) {
            pool.set(ability.abilityHrid, {
                abilityHrid: ability.abilityHrid,
                level: Number(ability.level) || 1,
                equipped: false,
            });
        }
    }
    for (const ability of equipped) pool.delete(ability.abilityHrid);
    return [...pool.values()];
}

/**
 * The block Metz's importer reads talismans from. It ignores `player.slottedTalismans`, reads this one on
 * any server despite its name, and keeps the worn talismans only when `player.equipment` holds a belt (its own
 * import code and a run of the site, 2026-12-28). Without `profileTalismans` it takes the worn set from
 * `loginTalismans`' slotted rows, so beside an owned list the worn one is always stated, empty or not.
 * @param {Array<Object>|null|undefined} worn - `slottedCombatTalismansForSim` rows
 * @param {Array<Object>} [owned] - Yourself only: see ownedCombatTalismans
 * @returns {{testServer: Object}|{}}
 */
function metzTalismanBlock(worn, owned = []) {
    if (!worn?.length && !owned.length) return {};
    return {
        testServer: {
            profileTalismans: { slottedTalismans: worn || [] },
            ...(owned.length > 0 && { loginTalismans: { characterTalismans: owned } }),
        },
    };
}

function toMetzCharacter(name, source, extra = {}) {
    const { hasMooPass, skills, speedGear, owned, enhancing, ownedTalismans } = extra;
    const skillExperience = buildSkillExperience(skills);
    const { equipment, skilling } = buildSkillingBlock({
        skills,
        equipment: source.player.equipment,
        speedGear,
        enhancing,
    });
    const totalLevel = buildTotalLevel(skills);
    const { slottedTalismans, ...playerWithoutTalismans } = source.player;
    const character = {
        name,
        player: { ...playerWithoutTalismans, equipment },
        ...metzTalismanBlock(slottedTalismans, ownedTalismans),
        ...(totalLevel && { totalLevel }),
        ...(skillExperience && { skillExperience }),
        abilities: dropBlankSlots(source.abilities, 'abilityHrid'),
        triggerMap: source.triggerMap,
        houseRooms: source.houseRooms,
        guildCombatBuffLevels: source.guildCombatBuffLevels,
        food: { '/action_types/combat': dropBlankSlots(source.food?.['/action_types/combat'], 'itemHrid') },
        drinks: { '/action_types/combat': dropBlankSlots(source.drinks?.['/action_types/combat'], 'itemHrid') },
        ...(hasMooPass !== undefined && { hasMooPass }),
    };
    if (skilling) character.skilling = skilling;
    if (owned) character.owned = owned;
    if (source.achievements && Object.keys(source.achievements).length) character.achievements = source.achievements;
    return character;
}

/**
 * Whether a character object describes the character this game page is playing, judged by id: an
 * `init_character_data` refresh or reconnect replaces `dataManager.characterData`, so a copy captured
 * before an await would fail an identity check and be read as bridged data. On an external simulator
 * page dataManager has no current character, so bridged data never matches.
 * @param {Object} characterObj
 * @returns {boolean}
 */
function isLiveCharacter(characterObj) {
    const currentId = dataManager.getCurrentCharacterId?.();
    const ownerId = characterObj?.character?.id;
    return Boolean(
        dataManager.characterData && currentId != null && ownerId != null && sameCharacterId(currentId, ownerId)
    );
}

function buildSelfMetzCharacter(characterObj, clientObj) {
    const source = constructSelfPlayer(characterObj, clientObj);
    const itemDetailMap = clientObj?.itemDetailMap;
    // On an external simulator page dataManager is intentionally empty. The GM bridge still
    // carries init_character_data, whose characterItems are the only inventory source there.
    // On the game page prefer the live collection so an emptied bag cannot fall back to the
    // login snapshot and resurrect items that are no longer owned.
    const hasLiveData = isLiveCharacter(characterObj);
    const inventoryItems = hasLiveData
        ? dataManager.getInventory() || []
        : Array.isArray(characterObj.characterItems)
          ? characterObj.characterItems
          : [];
    const mooPassBuffs = hasLiveData ? dataManager.getMooPassBuffs() : characterObj.mooPassBuffs || [];
    const mooPassExpireTime = hasLiveData
        ? dataManager.getMooPassExpireTime()
        : (characterObj.characterInfo?.mooPassExpireTime ?? null);
    const equippedAbilityHrids = new Set(
        (characterObj.combatUnit?.combatAbilities || []).map((ability) => ability.abilityHrid).filter(Boolean)
    );
    const character = toMetzCharacter(characterObj.character?.name || 'Player 1', source, {
        hasMooPass: resolveHasMooPass(mooPassExpireTime, mooPassBuffs),
        skills: characterObj.characterSkills,
        speedGear: buildSpeedGear(source.player?.equipment, inventoryItems, itemDetailMap),
        enhancing: buildSelfEnhancing(characterObj, hasLiveData),
        ownedTalismans: ownedCombatTalismans(characterObj.characterTalismans),
        owned: buildOwnedBlock({
            inventoryItems,
            itemDetailMap,
            characterAbilities: characterObj.characterAbilities,
            equippedAbilityHrids,
            capturedAt: hasLiveData ? new Date().toISOString() : bridgedSnapshotTime(),
        }),
    });

    // Saved combat loadouts, for Metz's loadout picker
    const loadouts = markGroupLoadout(
        getMetzLoadouts(characterObj.character?.id),
        partySlotLoadoutId(characterObj, characterObj.character?.id),
        {
            characterLoadoutMap: characterObj.characterLoadoutMap,
            items: inventoryItems,
            abilities: characterObj.characterAbilities,
            itemDetailMap,
        }
    );
    if (loadouts.length) {
        character.loadouts = loadouts;
    }
    return character;
}

/**
 * The View Loadout a teammate is exported in, as their one saved loadout, marked as the group one.
 * @param {Object} source - `constructPartyPlayer`'s result for the member wearing `loadout`
 * @param {Object} loadout - The stored View Loadout
 * @returns {Array<Object>}
 */
function viewedGroupLoadouts(source, loadout) {
    const abilities = loadout.equippedAbilities || [];
    return buildMetzLoadouts(
        [
            {
                id: 'group-combat',
                name: 'View Loadout',
                actionTypeHrid: '/action_types/combat',
                equipment: source.player.equipment,
                abilities: abilities.map((ability) => ({ ...ability, slot: ability.slotNumber })),
                food: source.food?.['/action_types/combat'],
                drinks: source.drinks?.['/action_types/combat'],
                abilityCombatTriggersMap: loadout.abilityCombatTriggersMap,
                consumableCombatTriggersMap: loadout.consumableCombatTriggersMap,
                talismans: source.player.slottedTalismans,
            },
        ],
        Object.fromEntries(abilities.map((ability) => [ability.abilityHrid, ability.level]))
    ).map((entry) => ({ ...entry, groupCombat: true }));
}

/**
 * A party member or a viewed player in Metz's shape, from their profile, or from a View Loadout over it.
 * @param {Object} profile - Their `profile_list` entry
 * @param {{loadout?: Object|null, markLoadout?: boolean, clientObj: Object, battleObj: Object|null,
 *   communityBuffs: Object|null}} options
 */
function buildTeammateMetzCharacter(profile, options) {
    const { loadout = null, markLoadout = false, clientObj, battleObj, communityBuffs } = options;
    const worn = loadout ? wearLoadout(profile, loadout) : { profile, battle: battleObj };
    const source = constructPartyPlayer(worn.profile, clientObj, worn.battle);
    const mooPass = profile.profile?.sharableCharacter?.hasMooPass;
    const character = toMetzCharacter(profile.characterName, source, {
        hasMooPass: typeof mooPass === 'boolean' ? mooPass : undefined,
        skills: profile.profile?.characterSkills,
        enhancing: buildTeammateEnhancing(profile, communityBuffs),
        speedGear: buildSpeedGear(
            Object.values(worn.profile.profile?.wearableItemMap || {}),
            [],
            clientObj?.itemDetailMap
        ),
    });
    const loadouts = loadout && markLoadout ? viewedGroupLoadouts(source, loadout) : [];
    if (loadouts.length) character.loadouts = loadouts;
    return character;
}

/**
 * Which gear a member is exported in, and what the import should say about it.
 *
 * A stored View Loadout wins only when it is newer than the cached profile (a profile of unknown age
 * counts as older, as it counts as stale everywhere else): an older loadout would silently replace
 * fresher information. Levels, houses and buffs always come from the profile, so a missing profile
 * still leaves the member out.
 * @param {string} name
 * @param {Object|null} profile
 * @param {ReturnType<typeof sharedProfileStatus>} status
 * @param {{capturedAt: number, loadout: Object}|null} shared
 * @param {number} now
 * @returns {{gearSource: 'loadout'|'profile', loadout: Object|null, warning: {level: string, text: string}|null}}
 */
function chooseGearSource(name, profile, status, shared, now) {
    const profileWarning = sharedProfileWarning(name, status, now);
    if (!shared || !profile) return { gearSource: 'profile', loadout: null, warning: profileWarning };

    const who = name || 'Unknown';
    const loadoutAge = formatProfileAge(profileAgeMs(shared.capturedAt, now));
    const profileAge = formatProfileAge(profileAgeMs(status.capturedAt, now));
    const newer = status.capturedAt === null || shared.capturedAt > status.capturedAt;
    if (newer) {
        const why = `newer than their profile (${profileAge})`;
        return {
            gearSource: 'loadout',
            loadout: shared.loadout,
            warning: status.stale
                ? {
                      level: 'stale',
                      text: `${who}: gear from their View Loadout (${loadoutAge}), ${why}; levels from a profile ${profileAge}. Open their profile to refresh their levels.`,
                  }
                : {
                      level: 'loadout',
                      text: `${who}: gear from their View Loadout (${loadoutAge}), ${why}; levels from their profile.`,
                  },
        };
    }
    const note = `Their View Loadout (${loadoutAge}) is older than their profile (${profileAge}), so the profile's gear was used.`;
    return {
        gearSource: 'profile',
        loadout: null,
        warning: profileWarning
            ? { ...profileWarning, text: `${profileWarning.text} ${note}` }
            : { level: 'loadout', text: `${who}: ${note}` },
    };
}

/**
 * Each other party member's cached profile and how far it can be trusted, in party-slot order.
 *
 * Shared by the team export (which turns it into warnings) and the profile panel's "export full
 * party" preview (which lists every member's profile age before anything is copied).
 *
 * @param {Object} characterObj - The character whose party is read: the live roster when it is
 *   `dataManager.characterData`, else its `partyInfo.partySlotMap`
 * @param {Array<Object>} profileList - Cached `profile_list` entries
 * @param {number} [now=Date.now()] - Reference time for profile ages
 * @param {{sharedLoadouts?: boolean}} [options] - `sharedLoadouts` weighs each member's stored View
 *   Loadout (Metz exports only; the Shykai party export stays profile-only)
 * @returns {Array<{characterId: string|number, name: string, profile: Object|null,
 *   status: ReturnType<typeof sharedProfileStatus>,
 *   gearSource: 'loadout'|'profile', loadout: Object|null, loadoutCapturedAt: number|null,
 *   warning: {level: string, text: string}|null}>} `loadout` is the stored View Loadout when it is the
 *   one to export; `loadoutCapturedAt` is when one was stored, used or not, and `loadoutSlotId` is what the
 *   member's party slot named then
 */
export function describePartyProfiles(characterObj, profileList, now = Date.now(), { sharedLoadouts = false } = {}) {
    const ownerId = characterObj?.character?.id;
    const members = [];
    // The live character's `partySlotMap` is frozen at login and emptied for a whole battle, so the
    // roster comes from dataManager (the newer of the last fight's and the last login payload's). A
    // bridged character (simulator page) has no live roster; its slot map is all there is, and a
    // disbanded party's names nobody.
    const bridgedParty = characterObj?.partyInfo;
    const roster = isLiveCharacter(characterObj)
        ? dataManager.getPartyMembers().members
        : Object.values((bridgedParty?.party?.status !== 'disbanded' && bridgedParty?.partySlotMap) || {});
    for (const member of roster) {
        if (!member?.characterID || sameCharacterId(member.characterID, ownerId)) continue;
        const profile =
            (profileList || []).find((entry) => sameCharacterId(entry?.characterID, member.characterID)) || null;
        const name = profile?.characterName || member.characterName || 'Unknown';
        const status = sharedProfileStatus(profile, now);
        // Looked up by this exporting character and this roster member's id, never by name
        const shared = sharedLoadouts ? getPartyLoadout(ownerId, member.characterID, now) : null;
        const { gearSource, loadout, warning } = chooseGearSource(name, profile, status, shared, now);
        members.push({
            characterId: member.characterID,
            name,
            profile,
            status,
            gearSource,
            loadout,
            loadoutCapturedAt: shared?.capturedAt ?? null,
            loadoutSlotId: shared?.slotLoadoutId ?? null,
            warning,
        });
    }
    return members;
}

/**
 * The profile with a View Loadout's gear, abilities and triggers in place of its own, plus the battle
 * shape `constructPartyPlayer` reads consumables and triggers from first, so the whole build is the
 * loadout's and no live battle data mixes into it. Abilities go in slot order, since
 * `constructPartyPlayer` fills slots in array order. Talismans are the loadout's own, or none when it lists
 * none (the rule of `applySharedLoadoutToDTO`): the profile's belong to the belt worn when it was shared.
 * @param {Object} profile - A `profile_list` entry
 * @param {Object} loadout - A stored View Loadout (combat-sim-party-loadouts-metz.js)
 * @returns {{profile: Object, battle: Object}}
 */
function wearLoadout(profile, loadout) {
    const slotOf = (row) => (Number.isFinite(row?.slotNumber) ? row.slotNumber : Number.MAX_SAFE_INTEGER);
    return {
        profile: {
            ...profile,
            profile: {
                ...profile.profile,
                wearableItemMap: loadout.wearableItemMap || {},
                combatConsumables: loadout.combatConsumables || [],
                equippedAbilities: [...(loadout.equippedAbilities || [])].sort((a, b) => slotOf(a) - slotOf(b)),
                abilityCombatTriggersMap: loadout.abilityCombatTriggersMap || {},
                consumableCombatTriggersMap: loadout.consumableCombatTriggersMap || {},
                slottedTalismans: loadout.slottedTalismans,
            },
        },
        battle: {
            players: [
                {
                    character: { id: profile.characterID },
                    combatConsumables: loadout.combatConsumables || [],
                    abilityCombatTriggersMap: loadout.abilityCombatTriggersMap || {},
                    consumableCombatTriggersMap: loadout.consumableCombatTriggersMap || {},
                },
            ],
        },
    };
}

/**
 * Build the intended character and every cached party member in Metz's team shape.
 *
 * A member whose cached profile carries no gear is still exported, at their real levels: the
 * team's size shapes the whole fight (who monsters hit, the level-gap debuff, the loot split),
 * where one member's missing gear shapes only their own part of it. A member with no cached
 * profile has nothing to export and is left out. Both, and any profile older than a day, are
 * reported through `options.warnings` so the import button can say so.
 *
 * A member whose View Loadout was stored on this device (combat-sim-party-loadouts-metz.js) is
 * exported in it when it is newer than their profile; `options.warnings` then names the source and
 * both ages, as it also does when an older one is passed over.
 *
 * @param {string|number|null} [expectedCharacterId] - The character the simulator was opened for
 * @param {{warnings?: Array<{name: string, level: string, text: string}>,
 *   selfLoadoutOverride?: Object|null}} [options] - `warnings` is appended to, one entry per party
 *   member whose profile needs attention. `selfLoadoutOverride` (the parameters of
 *   {@link applyLoadoutOverrideToMetzCharacter}) exports a saved loadout for your own character
 *   instead of what is worn now; the other members are untouched by it
 * @returns {Promise<Array<Object>|null>} null when the character is not (or is no longer) the
 *   expected one
 */
export async function constructMetzTeamExport(
    expectedCharacterId = null,
    { warnings = null, selfLoadoutOverride = null } = {}
) {
    const before = getCharacterData();
    if (!before) return null;
    const ownerId = before.character?.id;
    if (expectedCharacterId != null && !sameCharacterId(ownerId, expectedCharacterId)) return null;

    const profileList = await getProfileList();
    // Re-read after the await: another game tab can rewrite the bridged character meanwhile, and
    // this tab's own character can be switched, either of which would pair one character's
    // party with another's self. The same character's data can also be refreshed in the
    // meantime (a reconnect), so everything below is built from the copy read now
    const characterObj = getCharacterData();
    if (!characterObj || !sameCharacterId(characterObj.character?.id, ownerId)) return null;
    const clientObj = getClientData();
    const battleObj = getBattleData();
    const self = buildSelfMetzCharacter(characterObj, clientObj);
    const team = [selfLoadoutOverride ? applyLoadoutOverrideToMetzCharacter(self, selfLoadoutOverride) : self];

    const communityBuffs = buildCommunityBuffs(characterObj.communityBuffs, isLiveCharacter(characterObj));
    const members = describePartyProfiles(characterObj, profileList, Date.now(), { sharedLoadouts: true });
    for (const { characterId, name, profile, loadout, loadoutSlotId, warning } of members) {
        if (Array.isArray(warnings) && warning) warnings.push({ name, ...warning });
        if (!profile) continue;
        // A slot naming another loadout now means they changed their selection since it was viewed
        const slotId = partySlotLoadoutId(characterObj, characterId);
        team.push(
            buildTeammateMetzCharacter(profile, {
                loadout,
                markLoadout: !slotId || !loadoutSlotId || sameCharacterId(slotId, loadoutSlotId),
                clientObj,
                battleObj,
                communityBuffs,
            })
        );
    }
    return team;
}

/** Build one current or cached-profile character in Metz's import shape. */
export async function constructMetzCharacterExport(externalProfileId = null) {
    const characterObj = getCharacterData();
    if (!characterObj) return null;
    const clientObj = getClientData();

    if (externalProfileId && !sameCharacterId(externalProfileId, characterObj.character?.id)) {
        const profile = (await getProfileList()).find((entry) => sameCharacterId(entry.characterID, externalProfileId));
        if (!profile) return null;
        return buildTeammateMetzCharacter(profile, {
            clientObj,
            battleObj: getBattleData(),
            communityBuffs: buildCommunityBuffs(characterObj.communityBuffs, isLiveCharacter(characterObj)),
        });
    }
    return buildSelfMetzCharacter(characterObj, clientObj);
}

/**
 * Apply a saved combat loadout without overwriting tools learned from live equipment. `talismans` are the
 * loadout's own: the ones worn now never stay on, since they belong to the belt worn now. The owned list is
 * the character's, so it stays. A `groupCombat` mark is dropped, or the site would put that loadout on over
 * the one chosen here.
 */
export function applyLoadoutOverrideToMetzCharacter(
    character,
    { equipment, abilities, triggerMap, food, drinks, talismans }
) {
    const { equipment: strippedEquipment } = extractToolsFromEquipment((equipment || []).map((item) => ({ ...item })));
    const filledAbilities = dropBlankSlots(abilities, 'abilityHrid');
    const ownedEquipment = reconcileOwnedEquipment(character, strippedEquipment);
    const ownedAbilities = reconcileOwnedAbilities(character, filledAbilities);
    const { owned: previousOwned, testServer: previousTalismans, ...characterWithoutOwned } = character;
    const owned =
        ownedEquipment.length || ownedAbilities.length
            ? {
                  ...(previousOwned?.capturedAt && { capturedAt: previousOwned.capturedAt }),
                  equipment: ownedEquipment,
                  abilities: ownedAbilities,
              }
            : null;
    return {
        ...characterWithoutOwned,
        ...(character.loadouts && {
            loadouts: character.loadouts.map((loadout) => {
                const unmarked = { ...loadout };
                delete unmarked.groupCombat;
                return unmarked;
            }),
        }),
        player: { ...character.player, equipment: strippedEquipment },
        ...metzTalismanBlock(talismans, previousTalismans?.loginTalismans?.characterTalismans),
        abilities: filledAbilities,
        triggerMap: triggerMap || {},
        food: { '/action_types/combat': dropBlankSlots(food, 'itemHrid') },
        drinks: { '/action_types/combat': dropBlankSlots(drinks, 'itemHrid') },
        ...(owned && { owned }),
    };
}
