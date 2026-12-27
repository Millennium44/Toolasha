/**
 * Seeded fights for tests of the whole engine: `run` plays a party in a zone, a dungeon or a labyrinth room.
 *
 * The abilities, triggers and styles are the game's own (guild-trial-game-data.fixture.js); the zones, monsters and
 * gear are made up, in the shapes the game sends, so each mechanic gets a wearer.
 */
import { ENHANCEMENT_TABLE } from '../../../__fixtures__/wire/enhancement-scaling.js';
import CombatSimulator from './combat-simulator.js';
import { abilityDetailMap } from './dragon-planet.fixture.js';
import { setGameData } from './game-data.js';
import { TRIAL_GAME_DATA } from './guild-trial-game-data.fixture.js';
import Labyrinth from './labyrinth.js';
import Player from './player.js';
import { seedSimRng } from './rng.js';
import Zone from './zone.js';

const HOUR = 3600e9;
const FIELD = '/actions/combat/test_field';
export const DUNGEON = '/actions/combat/test_dungeon';
const [RAT, TOAD, OGRE] = ['/monsters/test_rat', '/monsters/test_toad', '/monsters/test_ogre'];

const levels = (stamina, others) => ({
    staminaLevel: stamina,
    intelligenceLevel: others,
    attackLevel: others,
    meleeLevel: others,
    defenseLevel: others,
    rangedLevel: others,
    magicLevel: others,
});

function monster(hrid, monsterLevels, abilities, isBoss = false) {
    return {
        hrid,
        isBoss,
        enrageTime: 60e9,
        experience: 50,
        combatDetails: {
            ...monsterLevels,
            combatStats: {
                combatStyleHrids: ['/combat_styles/smash'],
                damageType: '/damage_types/physical',
                attackInterval: 3e9,
                smashAccuracy: 0.4,
                smashDamage: 0.4,
                armor: 20,
                fireResistance: 10,
            },
        },
        abilities: abilities.map((name) => ({ abilityHrid: '/abilities/' + name, level: 20, minDifficultyTier: 0 })),
        dropTable: [
            { itemHrid: '/items/test_hide', dropRate: 0.6, minCount: 1, maxCount: 3, minDifficultyTier: 0 },
            { itemHrid: '/items/test_coin', dropRate: 1, minCount: 5, maxCount: 15, minDifficultyTier: 0 },
        ],
        rareDropTable: [],
    };
}

const weapon = (style, damageType, attackInterval, special) => ({
    equipmentDetail: {
        type: '/equipment_types/two_hand',
        combatStats: {
            combatStyleHrids: ['/combat_styles/' + style],
            damageType: '/damage_types/' + damageType,
            attackInterval,
            [style + 'Accuracy']: 0.5,
            [style + 'Damage']: 0.6,
            primaryTraining: '/skills/melee',
            focusTraining: '',
            ...special,
        },
        combatEnhancementBonuses: { [style + 'Accuracy']: 0.006, [style + 'Damage']: 0.007 },
    },
});

const consumable = (kind, cooldownDuration, detail, conditionHrid, comparator, value) => ({
    categoryHrid: '/item_categories/' + kind,
    consumableDetail: {
        cooldownDuration,
        hitpointRestore: 0,
        manapointRestore: 0,
        recoveryDuration: 0,
        buffs: null,
        ...detail,
        defaultCombatTriggers: [
            {
                dependencyHrid: '/combat_trigger_dependencies/self',
                conditionHrid: '/combat_trigger_conditions/' + conditionHrid,
                comparatorHrid: '/combat_trigger_comparators/' + comparator,
                value,
            },
        ],
    },
});

const buff = (unique, type, ratioBoost, flatBoost, duration) => ({
    uniqueHrid: '/buff_uniques/' + unique,
    typeHrid: '/buff_types/' + type,
    ratioBoost,
    ratioBoostLevelBonus: 0,
    flatBoost,
    flatBoostLevelBonus: 0,
    duration,
});

const spawn = (hrid, strength, rate = 1) => ({ combatMonsterHrid: hrid, difficultyTier: 0, rate, strength });
const spawns = (...list) => ({ maxSpawnCount: 3, maxTotalStrength: 4, spawns: list });

const { '/abilities/provoke': PROVOKE, '/abilities/shield_bash': SHIELD_BASH } = abilityDetailMap(false);

export const GAME_DATA = {
    ...TRIAL_GAME_DATA,
    dragonPlanetRules: true,
    enhancementLevelTotalBonusMultiplierTable: ENHANCEMENT_TABLE,
    abilityDetailMap: {
        ...TRIAL_GAME_DATA.abilityDetailMap,
        '/abilities/provoke': PROVOKE,
        '/abilities/shield_bash': SHIELD_BASH,
    },
    actionDetailMap: {
        [FIELD]: {
            buffs: [buff('field', 'combat_drop_rate', 0.1, 0, 0)],
            combatZoneInfo: {
                isDungeon: false,
                dungeonInfo: null,
                fightInfo: {
                    battlesPerBoss: 10,
                    bossSpawns: [spawn(OGRE, 3)],
                    randomSpawnInfo: spawns(spawn(RAT, 1, 3), spawn(TOAD, 2, 2)),
                },
            },
        },
        [DUNGEON]: {
            buffs: null,
            combatZoneInfo: {
                isDungeon: true,
                fightInfo: { randomSpawnInfo: null, bossSpawns: null, battlesPerBoss: 0 },
                dungeonInfo: {
                    maxWaves: 10,
                    fixedSpawnsMap: { 5: [spawn(TOAD, 2), spawn(TOAD, 2)], 10: [spawn(OGRE, 3)] },
                    randomSpawnInfoMap: { 0: spawns(spawn(RAT, 1)), 5: spawns(spawn(RAT, 1), spawn(TOAD, 2)) },
                    rewardDropTable: [{ itemHrid: '/items/test_chest', dropRate: 1, minCount: 1, maxCount: 1 }],
                },
            },
        },
    },
    combatMonsterDetailMap: {
        ...TRIAL_GAME_DATA.combatMonsterDetailMap,
        [RAT]: monster(RAT, levels(60, 65), ['scratch']),
        [TOAD]: monster(TOAD, levels(90, 85), ['stunning_blow', 'toughness', 'smoke_burst']),
        [OGRE]: monster(OGRE, levels(200, 130), ['fracturing_impact', 'berserk', 'pestilent_shot'], true),
    },
    itemDetailMap: {
        '/items/parry_sword': weapon('slash', 'physical', 2.8e9, { parry: 0.15 }),
        '/items/mayhem_flail': weapon('smash', 'physical', 3.2e9, { mayhem: 0.4 }),
        '/items/fury_spear': weapon('stab', 'physical', 2.6e9, { fury: 0.02 }),
        '/items/pierce_bow': weapon('ranged', 'physical', 3e9, { pierce: 0.4 }),
        '/items/curse_bow': weapon('ranged', 'physical', 3e9, { curse: 0.02, finisher: 0.3 }),
        '/items/elements_trident': weapon('magic', 'fire', 3e9, { blaze: 0.3, bloom: 0.3, ripple: 0.3 }),
        '/items/weaken_bulwark': weapon('smash', 'physical', 3.4e9, {
            weaken: 0.02,
            defensiveDamage: 0.3,
            physicalThorns: 0.2,
            retaliation: 0.3,
            armor: 60,
            threat: 200,
        }),
        '/items/cake': consumable('food', 20e9, { hitpointRestore: 300 }, 'missing_hp', 'greater_than_equal', 300),
        '/items/stew': consumable(
            'food',
            30e9,
            { hitpointRestore: 400, recoveryDuration: 20e9 },
            'missing_hp',
            'greater_than_equal',
            100
        ),
        '/items/gummy': consumable('food', 30e9, { manapointRestore: 300 }, 'missing_mp', 'greater_than_equal', 200),
        '/items/coffee': consumable(
            'drink',
            120e9,
            {
                buffs: [
                    buff('attack_coffee', 'attack_level', 0.05, 3, 120e9),
                    buff('coffee_speed', 'attack_speed', 0.1, 0, 90e9),
                ],
            },
            'attack_coffee',
            'is_inactive',
            0
        ),
    },
};

/** A player with one weapon and the abilities named; `scale` shrinks the levels for the runs that should lose */
export function dto(weaponName, abilities, { scale = 1, food = true } = {}) {
    const level = (value) => Math.round(value * scale);
    return {
        staminaLevel: level(120),
        intelligenceLevel: level(110),
        attackLevel: level(125),
        meleeLevel: level(125),
        defenseLevel: level(115),
        rangedLevel: level(125),
        magicLevel: level(125),
        equipment: { '/equipment_types/two_hand': { hrid: '/items/' + weaponName, enhancementLevel: 7 } },
        food: food
            ? ['cake', 'stew', 'gummy'].map((name) => ({ hrid: '/items/' + name, triggers: null }))
            : [null, null, null],
        drinks: food ? [{ hrid: '/items/coffee', triggers: null }, null, null] : [null, null, null],
        abilities: abilities.map((name) => ({ hrid: '/abilities/' + name, level: 40, triggers: null })),
        houseRooms: {},
        debuffOnLevelGap: 0,
    };
}

export const BULWARK = dto('weaken_bulwark', ['provoke', 'shield_bash', 'toughness', 'spike_shell']);
export const TRIDENT = dto('elements_trident', ['mystic_aura', 'elemental_affinity', 'firestorm', 'fireball']);
export const HEALER = dto('elements_trident', ['guardian_aura', 'mana_spring', 'frost_surge', 'water_strike']);
export const SPEAR = dto('fury_spear', ['fierce_aura', 'frenzy', 'puncture', 'penetrating_strike']);
export const PIERCER = dto('pierce_bow', ['critical_aura', 'precision', 'pestilent_shot', 'rain_of_arrows']);
export const CURSER = dto('curse_bow', ['steady_shot', 'penetrating_shot', 'smoke_burst']);
export const PARRIER = dto('parry_sword', ['maim', 'cleave', 'berserk']);
export const FLAIL = dto('mayhem_flail', ['fracturing_impact', 'stunning_blow', 'sweep']);
export const FRAIL = dto('mayhem_flail', ['stunning_blow'], { scale: 0.6 });

export const TALISMANS = { smite: 0.05, shatter: 0.1, overkill: 0.5, echo: 0.3, fortify: 0.08, consistency: 0.3 };

/** A Player from a DTO, in the slot of its index */
export function build(source, index, mechanics) {
    const player = Player.createFromDTO({ ...structuredClone(source), hrid: `player${index + 1}` });
    player.extraBuffs = [buff('house', 'wisdom', 0, 0.05, 0), buff('shrine', 'damage', 0.03, 0, 0)];
    if (mechanics) {
        // The gear fold writes the talisman mechanics once per worn set; run it first so these stay
        player._equipmentStats();
        player.talismanMechanics = { ...mechanics };
    }
    return player;
}

/**
 * Run one seeded fight.
 * @param {Object} options - The party (DTOs), where, how long in hours, and the seed; `room` makes it a labyrinth room
 * @returns {Object} The SimResult
 */
export function run({
    party,
    zone = FIELD,
    tier = 0,
    hours = 2,
    seed = 7,
    mechanics,
    room,
    rules = true,
    mode = 'off',
    credit = false,
}) {
    setGameData({ ...GAME_DATA, dragonPlanetRules: rules });
    seedSimRng(seed);
    const place = new Zone(zone, tier);
    const labyrinth = room ? new Labyrinth(OGRE, room, []) : null;
    const players = party.map((source, index) => build(source, index, mechanics));
    for (const player of players) player.zoneBuffs = labyrinth ? labyrinth.buffs : place.buffs;
    const simulator = new CombatSimulator(players, place, null, labyrinth, mode);
    simulator.creditsDamage = credit;
    return simulator.simulate(hours * HOUR);
}
