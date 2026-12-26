/**
 * A small fight for the same-fight tests, run on the real engine without a worker.
 *
 * Not a test file: shared by `same-fight.test.js` and `upgrade-advisor.same-fight.test.js`.
 */

import { buildExtraBuffs } from './combat-sim-runner.js';
import CombatSimulator from './engine/combat-simulator.js';
import { gameData as dragonGameData, ZONE_HRID } from './engine/dragon-planet.fixture.js';
import { buildPlayerExtraBuffs } from './engine/extra-buffs.js';
import { getGameData, setGameData } from './engine/game-data.js';
import Player from './engine/player.js';
import { deriveSeed, seedSimRng } from './engine/rng.js';
import Zone from './engine/zone.js';

export { ZONE_HRID };
export const RING = '/equipment_types/ring';
export const EARRINGS = '/equipment_types/earrings';
export const TRINKET = '/equipment_types/trinket';
export const MAIN_HAND = '/equipment_types/main_hand';
export const TWO_HAND = '/equipment_types/two_hand';

const gear = (type, combatStats, combatEnhancementBonuses = {}) => ({
    name: type,
    isTradable: true,
    itemLevel: 1,
    equipmentDetail: { type, combatStats, combatEnhancementBonuses },
});
const weapon = {
    combatStyleHrids: ['/combat_styles/smash'],
    damageType: '/damage_types/physical',
    primaryTraining: '/skills/melee',
    attackInterval: 3e9,
};
const roomBuff = (type, flatBoost, ratioBoost = 0) => ({
    uniqueHrid: '/buff_uniques/house_' + type,
    typeHrid: '/buff_types/' + type,
    ratioBoost,
    ratioBoostLevelBonus: ratioBoost,
    flatBoost,
    flatBoostLevelBonus: flatBoost,
    duration: 0,
});
const room = (name, buffs, coins) => ({
    name,
    usableInActionTypeMap: {},
    actionBuffs: [],
    globalBuffs: buffs,
    upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: coins }], 2: [{ itemHrid: '/items/coin', count: coins }] },
});

/**
 * Game data with two jewels that carry the same stats, a task badge, two weapons, and four house rooms: the
 * kitchen, the garden and the cellar add the same Wisdom, the gym damage too.
 * @returns {Object}
 */
export function fightGameData() {
    const data = dragonGameData();
    // Monsters too weak to kill anyone: clear losers are only stopped early for a build that does not die
    for (const monster of Object.values(data.combatMonsterDetailMap)) {
        monster.dropTable = [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1000, maxCount: 1000 }];
        Object.assign(monster.combatDetails, { attackLevel: 1, meleeLevel: 1, magicLevel: 1 });
    }
    return {
        ...data,
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, i) => i),
        itemDetailMap: {
            ...data.itemDetailMap,
            '/items/ring': gear(RING, { armor: 4 }, { armor: 0.5 }),
            '/items/earrings': gear(EARRINGS, { armor: 4 }, { armor: 0.5 }),
            // The same jewels, only worse
            '/items/dull_ring': gear(RING, { armor: 4, smashDamage: -0.4 }, { armor: 0.5 }),
            '/items/dull_earrings': gear(EARRINGS, { armor: 4, smashDamage: -0.4 }, { armor: 0.5 }),
            '/items/badge': gear(TRINKET, { taskDamage: 0.1 }, { taskDamage: 0.01 }),
            '/items/mace': gear(MAIN_HAND, { ...weapon, smashDamage: 0.5 }, { smashDamage: 0.01 }),
            '/items/spiked_bulwark': gear(TWO_HAND, { ...weapon, smashDamage: 0.5 }, { smashDamage: 0.01 }),
            '/items/great_mace': gear(TWO_HAND, { ...weapon, smashDamage: 0.5 }, { smashDamage: 0.01 }),
        },
        houseRoomDetailMap: {
            '/house_rooms/kitchen': room('Kitchen', [roomBuff('wisdom', 0.0625)], 1_000_000),
            '/house_rooms/garden': room('Garden', [roomBuff('wisdom', 0.0625)], 5_000_000),
            '/house_rooms/cellar': room('Cellar', [roomBuff('wisdom', 0.0625)], 1_000_000),
            '/house_rooms/gym': room('Gym', [roomBuff('wisdom', 0.0625), roomBuff('damage', 0, 0.25)], 50_000_000),
        },
    };
}

/**
 * A player of that data.
 * @param {string} [hrid]
 * @returns {Object} Player DTO
 */
export function fighter(hrid = 'player1') {
    return {
        hrid,
        staminaLevel: 150,
        intelligenceLevel: 100,
        attackLevel: 160,
        meleeLevel: 160,
        defenseLevel: 160,
        rangedLevel: 1,
        magicLevel: 1,
        equipment: {
            [MAIN_HAND]: { hrid: '/items/mace', enhancementLevel: 5 },
            [RING]: { hrid: '/items/ring', enhancementLevel: 2 },
            [EARRINGS]: { hrid: '/items/earrings', enhancementLevel: 2 },
            [TRINKET]: { hrid: '/items/badge', enhancementLevel: 2 },
        },
        food: [null, null, null],
        drinks: [null, null, null],
        abilities: [{ hrid: '/abilities/shield_bash', level: 60, triggers: null }, null, null, null],
        houseRooms: {
            '/house_rooms/kitchen': 1,
            '/house_rooms/garden': 1,
            '/house_rooms/cellar': 1,
            '/house_rooms/gym': 1,
        },
        talismans: [],
        guildCombatBuffs: [],
        achievementCombatBuffs: [],
        scrollBuffs: [],
        mooPass: false,
        taskMonsterHrids: [],
        debuffOnLevelGap: 0,
    };
}

/**
 * One worker's run of a `runSimulation` call, as the worker entry builds it.
 * @param {Object} params - `runSimulation` params
 * @returns {Object} SimResult, its wipe timestamps (wall clock) cleared
 */
export function runEngine(params) {
    const held = getGameData();
    try {
        setGameData(params.gameData);
        seedSimRng(deriveSeed(params.seed, 0));
        const zone = new Zone(params.zoneHrid, params.difficultyTier);
        const players = params.playerDTOs.map((dto) => {
            const own = structuredClone(dto);
            const player = Player.createFromDTO(own);
            player.zoneBuffs = zone.buffs;
            player.extraBuffs = buildPlayerExtraBuffs(buildExtraBuffs(params.communityBuffs), own);
            return player;
        });
        const simulator = new CombatSimulator(players, zone, () => {}, null, params.taskDamageMode);
        const result = structuredClone(simulator.simulate(params.hours * 3600e9));
        for (const wipe of result.wipeEvents || []) delete wipe.timestamp;
        return result;
    } finally {
        setGameData(held);
    }
}
