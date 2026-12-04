/**
 * Game data for the Dragon Planet engine tests (2026-12-04 test-server patch).
 *
 * The ability, buff and consumable records copy the shapes and values read off the test server's
 * initClientData (versionTimestamp 2026-12-04T05:50:49Z): Dragonbreath, Shield Bash, Provoke and Dragon Scale
 * Coffee. Fields the game sends as 0 are spelled out, since the engine reads them all. `live: true` builds the
 * pre-patch shapes instead (Shield Bash on 70% of armor, no Overall Resistance term, no expose, no Dragonbreath),
 * which is what the live server still sends.
 *
 * Not a test file: shared by `dragon-planet-combat.test.js` and its siblings.
 */

export const ONE_SECOND = 1e9;

export const ZONE_HRID = '/actions/combat/dragon_test_zone';
export const DRAGON = '/monsters/frostfire_dragon';
export const BRUTE = '/monsters/test_brute';
export const ELDER = '/monsters/elder_dragon';
export const THORN = '/monsters/thorn_dragon';
export const SKY = '/monsters/sky_dragon';
export const COFFEE = '/items/dragon_scale_coffee';

/**
 * One ability effect with every field the engine reads, zero unless given.
 * @param {Object} overrides - The fields this effect sets
 * @returns {Object} An abilityEffects entry
 */
export function effect(overrides) {
    return {
        targetType: 'enemy',
        effectType: '/ability_effect_types/damage',
        combatStyleHrid: '/combat_styles/smash',
        damageType: '/damage_types/physical',
        baseDamageFlat: 0,
        baseDamageFlatLevelBonus: 0,
        baseDamageRatio: 0,
        baseDamageRatioLevelBonus: 0,
        bonusAccuracyRatio: 0,
        bonusAccuracyRatioLevelBonus: 0,
        damageOverTimeRatio: 0,
        damageOverTimeDuration: 0,
        armorDamageRatio: 0,
        armorDamageRatioLevelBonus: 0,
        hpDrainRatio: 0,
        pierceChance: 0,
        blindChance: 0,
        blindDuration: 0,
        silenceChance: 0,
        silenceDuration: 0,
        stunChance: 0,
        stunDuration: 0,
        spendHpRatio: 0,
        buffs: null,
        ...overrides,
    };
}

const TARGET_ALIVE = [
    {
        dependencyHrid: '/combat_trigger_dependencies/targeted_enemy',
        conditionHrid: '/combat_trigger_conditions/current_hp',
        comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
        value: 1,
    },
];

function ability(hrid, fields) {
    return {
        hrid,
        isSpecialAbility: false,
        manaCost: 0,
        cooldownDuration: 10 * ONE_SECOND,
        castDuration: 0,
        defaultCombatTriggers: TARGET_ALIVE,
        ...fields,
    };
}

/**
 * @param {boolean} live - Pre-patch shapes (the live server) instead of the test server's
 * @returns {Object} abilityDetailMap
 */
export function abilityDetailMap(live) {
    const shieldBashDamage = live
        ? effect({
              baseDamageFlat: 10,
              baseDamageFlatLevelBonus: 0.1,
              baseDamageRatio: 0.3,
              baseDamageRatioLevelBonus: 0.003,
              armorDamageRatio: 0.7,
              armorDamageRatioLevelBonus: 0.007,
          })
        : effect({
              baseDamageFlat: 10,
              baseDamageFlatLevelBonus: 0.1,
              baseDamageRatio: 0.3,
              baseDamageRatioLevelBonus: 0.003,
              overallResistanceDamageRatio: 1,
              overallResistanceDamageRatioLevelBonus: 0.01,
          });
    const bashBuff = (type) => ({
        uniqueHrid: '/buff_uniques/shield_bash_' + type,
        typeHrid: '/buff_types/' + type,
        ratioBoost: 0,
        ratioBoostLevelBonus: 0,
        flatBoost: 0.2,
        flatBoostLevelBonus: 0,
        isPerDamageDealt: true,
        startTime: '0001-01-01T00:00:00Z',
        duration: 10 * ONE_SECOND,
    });
    const shieldBashEffects = live
        ? [shieldBashDamage]
        : [
              shieldBashDamage,
              effect({
                  targetType: 'self',
                  effectType: '/ability_effect_types/buff',
                  combatStyleHrid: '',
                  damageType: '',
                  buffs: ['armor', 'water_resistance', 'nature_resistance', 'fire_resistance'].map(bashBuff),
              }),
          ];
    const provokeBuffs = [
        {
            uniqueHrid: '/buff_uniques/provoke',
            typeHrid: '/buff_types/threat',
            ratioBoost: 5,
            ratioBoostLevelBonus: 0.05,
            flatBoost: 0,
            flatBoostLevelBonus: 0,
            duration: 65 * ONE_SECOND,
        },
    ];
    if (!live) {
        provokeBuffs.push({
            uniqueHrid: '/buff_uniques/provoke_expose',
            typeHrid: '/buff_types/expose',
            ratioBoost: 0.04,
            ratioBoostLevelBonus: 0.0004,
            ratioBoostCap: 0.5,
            flatBoost: 0,
            flatBoostLevelBonus: 0,
            duration: 65 * ONE_SECOND,
        });
    }
    const map = {
        '/abilities/shield_bash': ability('/abilities/shield_bash', {
            manaCost: 35,
            cooldownDuration: 12 * ONE_SECOND,
            castDuration: 0.3 * ONE_SECOND,
            abilityEffects: shieldBashEffects,
        }),
        '/abilities/provoke': ability('/abilities/provoke', {
            manaCost: 40,
            cooldownDuration: 60 * ONE_SECOND,
            castDuration: 0.5 * ONE_SECOND,
            abilityEffects: [
                effect({
                    targetType: 'self',
                    effectType: '/ability_effect_types/buff',
                    combatStyleHrid: '',
                    damageType: '',
                    buffs: provokeBuffs,
                }),
            ],
            defaultCombatTriggers: [],
        }),
        // A monster's stun: lands on a hit with certainty, so a test can place it
        '/abilities/stunning_blow': ability('/abilities/stunning_blow', {
            manaCost: 10,
            cooldownDuration: 15 * ONE_SECOND,
            castDuration: 1 * ONE_SECOND,
            abilityEffects: [
                effect({ baseDamageRatio: 0.5, stunChance: 1, stunDuration: 3 * ONE_SECOND, bonusAccuracyRatio: 5 }),
            ],
        }),
        '/abilities/silencing_shot': ability('/abilities/silencing_shot', {
            manaCost: 10,
            cooldownDuration: 15 * ONE_SECOND,
            castDuration: 0,
            abilityEffects: [effect({ baseDamageRatio: 0.1, silenceChance: 1, silenceDuration: 3 * ONE_SECOND })],
        }),
        '/abilities/fireball': ability('/abilities/fireball', {
            manaCost: 20,
            cooldownDuration: 8 * ONE_SECOND,
            castDuration: 1 * ONE_SECOND,
            abilityEffects: [
                effect({
                    combatStyleHrid: '/combat_styles/magic',
                    damageType: '/damage_types/fire',
                    baseDamageFlat: 20,
                    baseDamageRatio: 1,
                }),
            ],
        }),
    };
    if (!live) {
        // Real record (test server 2026-12-04): isCharged, 5 s charge, 20 s cooldown, 100 mana
        map['/abilities/dragonbreath'] = ability('/abilities/dragonbreath', {
            isCharged: true,
            manaCost: 100,
            cooldownDuration: 20 * ONE_SECOND,
            castDuration: 5 * ONE_SECOND,
            abilityEffects: [
                effect({
                    combatStyleHrid: '/combat_styles/dragonbreath',
                    damageType: '/damage_types/dragonbreath',
                    baseDamageRatio: 4,
                    baseDamageRatioLevelBonus: 0.04,
                }),
            ],
        });
    }
    return map;
}

function monster(levels, combatStats, abilities, extra = {}) {
    return {
        experience: 100,
        enrageTime: 600 * ONE_SECOND,
        abilities,
        ...extra,
        combatDetails: {
            ...levels,
            attackInterval: 3 * ONE_SECOND,
            combatStats: {
                combatStyleHrids: ['/combat_styles/smash'],
                damageType: '/damage_types/physical',
                attackInterval: 0,
                ...combatStats,
            },
        },
    };
}

/**
 * The whole game data payload for one test zone (a Frostfire-like dragon and a brute), in either shape.
 * @param {Object} [options]
 * @param {boolean} [options.live] - Pre-patch shapes
 * @param {boolean|undefined} [options.rules] - The payload's dragonPlanetRules flag (omitted when undefined)
 * @returns {Object} Game data for setGameData
 */
export function gameData({ live = false, rules, elder = false } = {}) {
    const dragonAbilities = live
        ? [{ abilityHrid: '/abilities/fireball', level: 20, minDifficultyTier: 0 }]
        : [
              { abilityHrid: '/abilities/dragonbreath', level: 1, minDifficultyTier: 0 },
              { abilityHrid: '/abilities/fireball', level: 20, minDifficultyTier: 0 },
          ];
    const data = {
        actionDetailMap: {
            [ZONE_HRID]: {
                buffs: null,
                combatZoneInfo: {
                    isDungeon: false,
                    dungeonInfo: null,
                    fightInfo: {
                        bossSpawns: null,
                        randomSpawnInfo: {
                            maxSpawnCount: 2,
                            maxTotalStrength: 200,
                            spawns: [
                                { combatMonsterHrid: DRAGON, difficultyTier: 0, rate: 1, strength: 100 },
                                { combatMonsterHrid: BRUTE, difficultyTier: 0, rate: 1, strength: 100 },
                            ],
                        },
                    },
                },
            },
        },
        abilityDetailMap: abilityDetailMap(live),
        combatMonsterDetailMap: {
            // Frostfire Dragon's resistances and Attack level (test server); the other levels are smaller so a
            // party survives an hour of it
            [DRAGON]: monster(
                {
                    staminaLevel: 150,
                    intelligenceLevel: 150,
                    attackLevel: 270,
                    meleeLevel: 120,
                    defenseLevel: 120,
                    rangedLevel: 1,
                    magicLevel: 120,
                },
                { armor: 50, waterResistance: 50, natureResistance: 30, fireResistance: 50 },
                dragonAbilities,
                // All four dragons carry isBoss in the test server's combatMonsterDetailMap (read 2026-12-04)
                { isBoss: true }
            ),
            [BRUTE]: monster(
                {
                    staminaLevel: 120,
                    intelligenceLevel: 60,
                    attackLevel: 110,
                    meleeLevel: 110,
                    defenseLevel: 90,
                    rangedLevel: 1,
                    magicLevel: 1,
                },
                { armor: 30 },
                [{ abilityHrid: '/abilities/stunning_blow', level: 1, minDifficultyTier: 0 }],
                { isBoss: true }
            ),
        },
        combatStyleDetailMap: {
            '/combat_styles/smash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 } },
            '/combat_styles/magic': { skillExpMap: { '/skills/magic': 1 } },
        },
        combatTriggerDependencyDetailMap: {
            '/combat_trigger_dependencies/self': { isSingleTarget: true },
            '/combat_trigger_dependencies/targeted_enemy': { isSingleTarget: true },
            '/combat_trigger_dependencies/all_enemies': { isSingleTarget: false },
            '/combat_trigger_dependencies/all_allies': { isSingleTarget: false },
        },
    };
    if (!live) {
        // Real consumableDetail, default trigger included (test server initClientData, read 2026-12-04)
        data.itemDetailMap = {
            [COFFEE]: {
                hrid: COFFEE,
                categoryHrid: '/item_categories/drink',
                consumableDetail: {
                    cooldownDuration: 300 * ONE_SECOND,
                    hitpointRestore: 0,
                    manapointRestore: 0,
                    recoveryDuration: 0,
                    buffs: [
                        {
                            uniqueHrid: '/buff_uniques/dragon_scale_coffee',
                            typeHrid: '/buff_types/dragonbreath_resistance',
                            ratioBoost: 0,
                            ratioBoostLevelBonus: 0,
                            flatBoost: 300,
                            flatBoostLevelBonus: 0,
                            duration: 300 * ONE_SECOND,
                        },
                    ],
                    defaultCombatTriggers: [
                        {
                            dependencyHrid: '/combat_trigger_dependencies/self',
                            conditionHrid: '/combat_trigger_conditions/dragon_scale_coffee',
                            comparatorHrid: '/combat_trigger_comparators/is_inactive',
                            value: 0,
                        },
                    ],
                },
            },
        };
    }
    if (elder) {
        // Dragon Planet's fightInfo as the test server sends it (read 2026-12-04): up to 3 dragons within strength
        // 250 (Frostfire 70, Thorn 80, Sky 100, tier 0), and the Elder Dragon from bossSpawns every 10th battle.
        // Thorn, Sky and Elder borrow the fixture Frostfire's stats; every dragon is isBoss in the data.
        data.actionDetailMap[ZONE_HRID].combatZoneInfo.fightInfo = {
            randomSpawnInfo: {
                maxSpawnCount: 3,
                maxTotalStrength: 250,
                spawns: [
                    { combatMonsterHrid: DRAGON, difficultyTier: 0, rate: 1, strength: 70 },
                    { combatMonsterHrid: THORN, difficultyTier: 0, rate: 1, strength: 80 },
                    { combatMonsterHrid: SKY, difficultyTier: 0, rate: 1, strength: 100 },
                ],
            },
            bossSpawns: [{ combatMonsterHrid: ELDER, difficultyTier: 0 }],
            battlesPerBoss: 10,
        };
        for (const hrid of [THORN, SKY, ELDER]) {
            data.combatMonsterDetailMap[hrid] = { ...data.combatMonsterDetailMap[DRAGON] };
        }
    }
    if (rules !== undefined) data.dragonPlanetRules = rules;
    return data;
}

/**
 * A wark-like tank: thorns, retaliation, crit, armor, Shield Bash and Provoke, plus Smite and Shatter on the
 * talisman mechanics (set directly; the belt arithmetic is not what these tests are about).
 * @param {Function} Player - The engine's Player class
 * @param {Object} [options]
 * @param {string} [options.hrid]
 * @returns {Object} The player, wired the way the worker wires one
 */
export function tank(Player, { hrid = 'tank', coffee = false } = {}) {
    const player = Player.createFromDTO({
        hrid,
        staminaLevel: 150,
        intelligenceLevel: 120,
        attackLevel: 140,
        meleeLevel: 140,
        defenseLevel: 160,
        rangedLevel: 1,
        magicLevel: 1,
        equipment: {},
        food: [null, null, null],
        drinks: [coffee ? { hrid: COFFEE, triggers: null } : null, null, null],
        abilities: [
            { hrid: '/abilities/provoke', level: 50, triggers: null },
            { hrid: '/abilities/shield_bash', level: 60, triggers: null },
            null,
            null,
        ],
        houseRooms: {},
        debuffOnLevelGap: 0,
    });
    const flat = (type, flatBoost) => ({
        uniqueHrid: '/buff_uniques/test_' + type,
        typeHrid: '/buff_types/' + type,
        ratioBoost: 0,
        ratioBoostLevelBonus: 0,
        flatBoost,
        flatBoostLevelBonus: 0,
        duration: 0,
    });
    player.zoneBuffs = null;
    player.extraBuffs = [
        flat('physical_thorns', 0.3),
        flat('elemental_thorns', 0.3),
        flat('retaliation', 0.25),
        flat('critical_rate', 0.2),
        flat('critical_damage', 0.4),
        flat('armor', 60),
        flat('fire_resistance', 40),
        flat('water_resistance', 40),
        flat('nature_resistance', 40),
        flat('physical_amplify', 0.1),
        flat('fire_amplify', 0.1),
    ];
    // The equipment fold (cached per worn set) writes talismanMechanics; run it first so the values set here stay
    player._equipmentStats();
    player.talismanMechanics = { smite: 0.05, shatter: 0.1 };
    return player;
}

/**
 * The fields of a run's result that every number a player reads comes from, as one string.
 * @param {Object} result - SimResult
 * @returns {string} Stable JSON
 */
export function digest(result) {
    return JSON.stringify({
        encounters: result.encounters,
        deaths: result.deaths,
        attacks: result.attacks,
        experienceGained: result.experienceGained,
        consumablesUsed: result.consumablesUsed,
        hitpointsGained: result.hitpointsGained,
        manapointsGained: result.manapointsGained,
        manaUsed: result.manaUsed,
        abilityCasts: result.abilityCasts,
    });
}

/**
 * FNV-1a over a string, as 8 hex digits: a pin short enough to read in a test.
 * @param {string} text
 * @returns {string}
 */
export function fnv(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}
