/**
 * Whole seeded results, pinned: a change meant only to make the engine faster must not move a digit.
 *
 * Each case runs a seeded fight and hashes the entire SimResult plus the next number of every random stream, so an
 * extra, missing or reordered draw shows as well. The pins were taken from the engine before the 2026-12-26 speed
 * work. A change that means to alter results (a mechanic, a game patch) has to update them: run the file, read the
 * new hashes off the failures, and say in the commit why they moved.
 *
 * The abilities, triggers and styles are the game's own (guild-trial-game-data.fixture.js); the zones, monsters and
 * gear are made up, in the shapes the game sends, so each mechanic gets a wearer.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { ENHANCEMENT_TABLE } from '../../../__fixtures__/wire/enhancement-scaling.js';
import CombatSimulator from './combat-simulator.js';
import { abilityDetailMap, fnv } from './dragon-planet.fixture.js';
import { setGameData } from './game-data.js';
import { simulateGuildCombat } from './guild-combat-simulator.js';
import { TRIAL_GAME_DATA } from './guild-trial-game-data.fixture.js';
import Labyrinth from './labyrinth.js';
import Player from './player.js';
import { clearSimRng, random, randomSetup, randomSpawn, seedSimRng } from './rng.js';
import Zone from './zone.js';

const HOUR = 3600e9;
const FIELD = '/actions/combat/test_field';
const DUNGEON = '/actions/combat/test_dungeon';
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

const GAME_DATA = {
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
function dto(weaponName, abilities, { scale = 1, food = true } = {}) {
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

const BULWARK = dto('weaken_bulwark', ['provoke', 'shield_bash', 'toughness', 'spike_shell']);
const TRIDENT = dto('elements_trident', ['mystic_aura', 'elemental_affinity', 'firestorm', 'fireball']);
const HEALER = dto('elements_trident', ['guardian_aura', 'mana_spring', 'frost_surge', 'water_strike']);
const SPEAR = dto('fury_spear', ['fierce_aura', 'frenzy', 'puncture', 'penetrating_strike']);
const PIERCER = dto('pierce_bow', ['critical_aura', 'precision', 'pestilent_shot', 'rain_of_arrows']);
const CURSER = dto('curse_bow', ['steady_shot', 'penetrating_shot', 'smoke_burst']);
const PARRIER = dto('parry_sword', ['maim', 'cleave', 'berserk']);
const FLAIL = dto('mayhem_flail', ['fracturing_impact', 'stunning_blow', 'sweep']);
const FRAIL = dto('mayhem_flail', ['stunning_blow'], { scale: 0.6 });

const TALISMANS = { smite: 0.05, shatter: 0.1, overkill: 0.5, echo: 0.3, fortify: 0.08, consistency: 0.3 };

function build(source, index, mechanics) {
    const player = Player.createFromDTO({ ...structuredClone(source), hrid: `player${index + 1}` });
    player.extraBuffs = [buff('house', 'wisdom', 0, 0.05, 0), buff('shrine', 'damage', 0.03, 0, 0)];
    if (mechanics) {
        // The gear fold writes the talisman mechanics once per worn set; run it first so these stay
        player._equipmentStats();
        player.talismanMechanics = { ...mechanics };
    }
    return player;
}

/** Everything the run returned and the next draw of each stream, as one hash; the wall clock is the only thing left out */
function pin(result) {
    const text = JSON.stringify([result, random(), randomSpawn(), randomSetup()], (key, value) =>
        key === 'timestamp' ? undefined : value
    );
    return fnv(text);
}

function run({ party, zone = FIELD, tier = 0, hours = 2, seed = 7, mechanics, room, rules = true, mode = 'off' }) {
    setGameData({ ...GAME_DATA, dragonPlanetRules: rules });
    seedSimRng(seed);
    const place = new Zone(zone, tier);
    const labyrinth = room ? new Labyrinth(OGRE, room, []) : null;
    const players = party.map((source, index) => build(source, index, mechanics));
    for (const player of players) player.zoneBuffs = labyrinth ? labyrinth.buffs : place.buffs;
    return new CombatSimulator(players, place, null, labyrinth, mode).simulate(hours * HOUR);
}

/** The damage sources a run used, over every attacker and target */
function sources(result) {
    const names = Object.values(result.attacks).flatMap((byTarget) => Object.values(byTarget).flatMap(Object.keys));
    return new Set(names);
}

const died = (result) => Object.keys(result.deaths).some((hrid) => hrid.startsWith('player'));

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('seeded results do not move', () => {
    test('solo zone with food and a drink', () => {
        const result = run({ party: [SPEAR], hours: 5 });
        expect(result.encounters).toBeGreaterThan(100);
        expect(Object.keys(result.consumablesUsed.player1)).toEqual(expect.arrayContaining(['/items/coffee']));
        expect(pin(result)).toBe('54520ced');
    });

    test('three-player zone', () => {
        const result = run({ party: [BULWARK, TRIDENT, CURSER], tier: 1 });
        expect([...sources(result)]).toEqual(expect.arrayContaining(['blaze', 'physicalThorns', 'retaliation']));
        expect(pin(result)).toBe('2d63abca');
    });

    test('five-player dungeon with parry, mayhem, pierce, fury and weaken', () => {
        const result = run({ party: [BULWARK, HEALER, PARRIER, SPEAR, PIERCER], zone: DUNGEON });
        expect(result.dungeonsCompleted).toBeGreaterThan(2);
        expect(result.hitpointsGained.player3.parry ?? result.hitpointsGained.player1.parry).toBeGreaterThan(0);
        expect(pin(result)).toBe('8830aed2');
    });

    test('dungeon with deaths and wipes', () => {
        const result = run({ party: [FRAIL, FLAIL], zone: DUNGEON, tier: 1 });
        expect(result.dungeonsFailed).toBeGreaterThan(2);
        expect(died(result)).toBe(true);
        expect(pin(result)).toBe('81404bc7');
    });

    test('zone with deaths and respawns, task damage on', () => {
        const result = run({ party: [FRAIL], tier: 1, mode: 'everyFight' });
        expect(died(result)).toBe(true);
        expect(pin(result)).toBe('4146aea2');
    });

    test('every talisman special at once', () => {
        const party = [BULWARK, FLAIL, TRIDENT];
        const result = run({ party, tier: 1, mechanics: TALISMANS });
        const pinned = pin(result);
        expect(pinned).toBe('b1953ea2');
        expect(pin(run({ party, tier: 1 }))).not.toBe(pinned);
    });

    test('the rules before the Dragon Planet patch', () => {
        expect(pin(run({ party: [PARRIER, PIERCER], rules: false, mechanics: TALISMANS }))).toBe('a1ad6e00');
    });

    test('labyrinth room, won and lost', () => {
        const won = run({ party: [dto('fury_spear', ['frenzy', 'puncture'], { food: false })], room: 60 });
        expect(won.encounters).toBeGreaterThan(10);
        expect(pin(won)).toBe('e61bc838');
        const lost = run({ party: [dto('mayhem_flail', ['stunning_blow'], { food: false })], room: 160 });
        expect(lost.labyAttemptCount).toBeGreaterThan(lost.encounters);
        expect(pin(lost)).toBe('bb6e4689');
    });

    test.each([
        [true, '9e59b160'],
        [false, 'b2d24500'],
    ])('guild trial, players reset between tiers: %s', (resetBetweenTiers, expected) => {
        setGameData(GAME_DATA);
        // Far above what they fight, so the trial clears a few tiers and the reset has something to reset
        const strong = (source) =>
            Object.fromEntries(Object.entries(source).map(([k, v]) => [k, k.endsWith('Level') ? v * 6 : v]));
        const members = [BULWARK, TRIDENT, HEALER, SPEAR, PIERCER, CURSER].map((source, index) => ({
            name: `m${index}`,
            dto: { ...strong(source), hrid: `player${index + 1}` },
        }));
        const scenario = {
            kind: 'combat',
            trialHrid: '/guild_combat/badger',
            startTier: 1,
            resetBetweenTiers,
            seconds: 1200,
            runs: 2,
            seed: 11,
            members,
        };
        const attempts = simulateGuildCombat(scenario, () => {}, true);
        expect(attempts[0].tiers.length).toBeGreaterThan(1);
        expect(pin(attempts)).toBe(expected);
    });
});
