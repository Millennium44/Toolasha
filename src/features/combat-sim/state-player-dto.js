/**
 * The sim's player, from an account state
 *
 * {@link playerDtoFromState} builds what `buildPlayerDTO` builds from the live character, with the combat loadout put
 * over it (`applyLoadoutSnapshotToDTO`, `keepWorn`), from a state alone. It reads nothing of the character being
 * played, so a made-up state (a purchase applied, a skill at another level) fights as itself.
 *
 * Where it differs from the sim's builder:
 * - a piece the loadout names that is not owned: the combat kit keeps the worn one, which is what the character can put
 *   on; the sim's builder puts the named piece on
 * - a house room at level 0 is left out, which the engine does too
 *
 * The sim takes community buffs for the whole run beside the player (`getCommunityBuffs`); a caller that simulates a
 * state passes them from `state.ambient.communityBuffs` and `state.combat.mooPass`. `taskMonsterHrids` are the tasks of
 * the moment the state was read: a run about a later time clears them.
 */

import { COMBAT_SCROLL_BUFF_TYPES } from '../../utils/combat-scroll-buffs.js';
import { toSimTalismans } from '../../utils/talisman-bonuses.js';

const COMBAT = '/action_types/combat';

/** The levels a player DTO carries */
const SKILLS = [
    'stamina',
    'intelligence',
    'attack',
    'melee',
    'defense',
    'ranged',
    'magic',
    'woodcutting',
    'foraging',
    'milking',
    'cooking',
    'brewing',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'alchemy',
    'enhancing',
];

/**
 * @param {import('../../utils/account-state.js').AccountState} state - Not changed
 * @param {Object} gameData - From `buildGameDataPayload()`, or `initClientData`; only `itemDetailMap` is read
 * @returns {Object|null} A player DTO of its own, free to edit. Null for a state with no `combat` block or combat kit
 *   (one built by hand), or without game data: a player with no gear must not pass for this one
 */
export function playerDtoFromState(state, gameData) {
    const combat = state?.combat;
    const kit = state?.kits?.[COMBAT];
    const itemDetailMap = gameData?.itemDetailMap;
    if (!combat || !kit || !itemDetailMap) return null;

    const equipment = {};
    for (const { itemHrid, enhancementLevel } of Object.values(kit.equipment)) {
        const type = itemDetailMap[itemHrid]?.equipmentDetail?.type;
        if (type) equipment[type] = { hrid: itemHrid, enhancementLevel: enhancementLevel || 0 };
    }

    const { communityBuffs = [], personalBuffs, guildBuffs, achievementBuffs } = state.ambient || {};
    const community = (name) =>
        communityBuffs.find((buff) => buff.hrid === `/community_buff_types/${name}`)?.level || 0;
    const scrolls = new Set((personalBuffs?.[COMBAT] || []).map((buff) => buff.typeHrid));
    const talismans = combat.talismans.length ? { talismans: toSimTalismans(combat.talismans) } : {};

    return structuredClone({
        ...Object.fromEntries(SKILLS.map((name) => [`${name}Level`, state.skills[`/skills/${name}`]?.level ?? 1])),
        hrid: 'player1',
        debuffOnLevelGap: 0,
        equipment,
        food: combat.food,
        drinks: combat.drinks,
        abilities: combat.abilities,
        houseRooms: Object.fromEntries(Object.entries(state.houseRooms).filter(([, level]) => level > 0)),
        tokenUpgrades: combat.tokenUpgrades,
        communityBuffLevels: {
            productionEfficiency: community('production_efficiency'),
            enhancingSpeed: community('enhancing_speed'),
            gatheringQuantity: community('gathering_quantity'),
            experience: community('experience'),
        },
        guildCombatBuffs: guildBuffs?.[COMBAT] || [],
        achievementCombatBuffs: achievementBuffs?.[COMBAT] || [],
        achievementBuffsOff: [],
        guildShrineLevels: combat.shrineLevels,
        scrollBuffs: COMBAT_SCROLL_BUFF_TYPES.filter((typeHrid) => scrolls.has(typeHrid)),
        mooPass: combat.mooPass,
        ...talismans,
        taskMonsterHrids: combat.taskMonsterHrids,
        taskMonsterRemaining: combat.taskMonsterRemaining,
    });
}
