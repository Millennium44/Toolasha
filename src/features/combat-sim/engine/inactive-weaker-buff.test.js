/**
 * "Is inactive" on a buff the ability applies counts as met when the buff on the unit is weaker than what the cast
 * would give (the game developer's rule, issue #1272 point 15; not observed live).
 *
 * Every check goes through `Ability.shouldTrigger`, and the buffs on the units come from the simulator's own cast
 * path (`processAbilityBuffEffect`) or, for debuffs, from `addBuff` with an applier (the call the damage path makes),
 * so the value compared is the one the engine stores. The last block runs a whole seeded simulation where the only buff
 * source is the player's own abilities and pins its totals: the rule must never read a caster's own buff as weaker
 * and recast it every cooldown.
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';

import Ability from './ability.js';
import CombatSimulator from './combat-simulator.js';
import CombatUnit from './combat-unit.js';
import { setGameData } from './game-data.js';
import { TRIAL_GAME_DATA } from './guild-trial-game-data.fixture.js';
import Monster from './monster.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import Trigger from './trigger.js';
import Zone from './zone.js';

const ONE_SECOND = 1e9;
const SELF = '/combat_trigger_dependencies/self';
const TARGET = '/combat_trigger_dependencies/targeted_enemy';
const ALL_ALLIES = '/combat_trigger_dependencies/all_allies';
const IS_ACTIVE = '/combat_trigger_comparators/is_active';
const IS_INACTIVE = '/combat_trigger_comparators/is_inactive';
const AT_LEAST = '/combat_trigger_comparators/greater_than_equal';

const FIERCE_AURA = '/abilities/fierce_aura';
const FIERCE_CONDITION = '/combat_trigger_conditions/fierce_aura';
const FIERCE_UNIQUE = '/buff_uniques/fierce_aura';
const BERSERK = '/abilities/berserk';
const PUNCTURE = '/abilities/puncture';
const TOUGHNESS = '/abilities/toughness';
const PER_DAMAGE = '/abilities/test_per_damage_berserk';
const FOCUS = '/abilities/test_focus';
const QUICK_AURA = '/abilities/test_quick_fierce_aura';
const WASP = '/monsters/trial_wasp';
const ZONE_HRID = '/actions/combat/test_meadow';
const DUMMY = '/monsters/test_dummy';

/** The trial data, plus two synthetic abilities: a per-damage Berserk and a melee-level self buff */
function gameData() {
    const berserk = TRIAL_GAME_DATA.abilityDetailMap[BERSERK];
    return {
        ...TRIAL_GAME_DATA,
        dragonPlanetRules: true,
        abilityDetailMap: {
            ...TRIAL_GAME_DATA.abilityDetailMap,
            [PER_DAMAGE]: {
                ...berserk,
                hrid: PER_DAMAGE,
                abilityEffects: [
                    {
                        ...berserk.abilityEffects[0],
                        buffs: [{ ...berserk.abilityEffects[0].buffs[0], isPerDamageDealt: true }],
                    },
                ],
            },
            // Fierce Aura on a 5 s cooldown: it reads its own running aura every 5 s of its 120 s
            [QUICK_AURA]: {
                ...TRIAL_GAME_DATA.abilityDetailMap[FIERCE_AURA],
                hrid: QUICK_AURA,
                manaCost: 10,
                cooldownDuration: 5 * ONE_SECOND,
            },
            // Raises the caster's melee level for 3 s every 7 s: the Fierce Aura it casts would give a different
            // value from one moment to the next
            [FOCUS]: {
                ...berserk,
                hrid: FOCUS,
                manaCost: 0,
                cooldownDuration: 7 * ONE_SECOND,
                castDuration: 0,
                abilityEffects: [
                    {
                        ...berserk.abilityEffects[0],
                        buffs: [
                            {
                                uniqueHrid: '/buff_uniques/test_focus',
                                typeHrid: '/buff_types/melee_level',
                                ratioBoost: 0,
                                ratioBoostLevelBonus: 0,
                                flatBoost: 25,
                                flatBoostLevelBonus: 0,
                                startTime: '0001-01-01T00:00:00Z',
                                duration: 3 * ONE_SECOND,
                            },
                        ],
                    },
                ],
                defaultCombatTriggers: [],
            },
        },
    };
}

beforeEach(() => {
    setGameData(gameData());
});

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

/** A player-side unit at a melee level */
function player(hrid, meleeLevel = 100) {
    const unit = new CombatUnit();
    unit.isPlayer = true;
    unit.hrid = hrid;
    unit.meleeLevel = meleeLevel;
    unit.updateCombatDetails();
    unit.combatDetails.currentHitpoints = 1000;
    unit.combatDetails.maxHitpoints = 1000;
    return unit;
}

/** A simulator holding the given players, for its cast path */
function simWith(players, enemies = []) {
    const sim = new CombatSimulator(players, { hrid: ZONE_HRID, difficultyTier: 0, isDungeon: false });
    sim.enemies = enemies;
    sim.simulationTime = 0;
    return sim;
}

/** `caster` casts `ability`'s buff effects through the simulator, at time `t` */
function castBuffs(sim, caster, ability, t = 0) {
    sim.simulationTime = t;
    for (const effect of ability.abilityEffects) {
        if (effect.effectType === '/ability_effect_types/buff') sim.processAbilityBuffEffect(caster, ability, effect);
    }
}

/** An ability whose triggers are cleared of cooldown, so only its rows decide */
function ready(hrid, level, triggers = null) {
    const ability = new Ability(hrid, level, triggers);
    ability.lastUsed = Number.MIN_SAFE_INTEGER;
    return ability;
}

describe('Fierce Aura (all allies, scaled by the caster melee level)', () => {
    test('a weaker aura from an ally does not hold my aura back', () => {
        const me = player('me', 100);
        const ally = player('ally', 50);
        const sim = simWith([me, ally]);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1));
        expect(me.combatBuffs[FIERCE_UNIQUE]).toBeTruthy();

        expect(ready(FIERCE_AURA, 1).shouldTrigger(1, me, null, [me, ally], [])).toBe(true);
    });

    test('an aura of equal strength holds it back', () => {
        const me = player('me', 100);
        const ally = player('ally', 100);
        const sim = simWith([me, ally]);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1));

        expect(ready(FIERCE_AURA, 1).shouldTrigger(1, me, null, [me, ally], [])).toBe(false);
    });

    test('a stronger aura holds it back', () => {
        const me = player('me', 100);
        const ally = player('ally', 150);
        const sim = simWith([me, ally]);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1));

        expect(ready(FIERCE_AURA, 1).shouldTrigger(1, me, null, [me, ally], [])).toBe(false);
    });

    test('my own aura up, beside a weaker one from an ally, holds it back', () => {
        const me = player('me', 100);
        const ally = player('ally', 50);
        const sim = simWith([me, ally]);
        const mine = ready(FIERCE_AURA, 1);
        castBuffs(sim, me, mine);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1), ONE_SECOND);

        expect(mine.shouldTrigger(2 * ONE_SECOND, me, null, [me, ally], [])).toBe(false);
    });

    test('my own aura is never weaker than my cast, even after my melee level rose', () => {
        const me = player('me', 100);
        const sim = simWith([me]);
        const mine = ready(FIERCE_AURA, 1);
        castBuffs(sim, me, mine);
        me.meleeLevel = 140;
        me.updateCombatDetails();

        expect(mine.shouldTrigger(ONE_SECOND, me, null, [me], [])).toBe(false);
    });

    test('at its expiry instant, before the expiry event prunes it, my own aura still holds it back', () => {
        const me = player('me', 100);
        const sim = simWith([me]);
        const mine = ready(FIERCE_AURA, 1);
        castBuffs(sim, me, mine);
        const expiry = me.combatBuffs[FIERCE_UNIQUE].startTime + me.combatBuffs[FIERCE_UNIQUE].duration;
        me.meleeLevel = 140;
        me.updateCombatDetails();

        // An earlier event at the same instant checks triggers while the aura is still in combatBuffs
        expect(me.combatBuffs[FIERCE_UNIQUE]).toBeTruthy();
        expect(mine.shouldTrigger(expiry, me, null, [me], [])).toBe(false);
        // Once the expiry event has pruned it, it is inactive as before
        me.removeExpiredBuffs(expiry);
        expect(mine.shouldTrigger(expiry, me, null, [me], [])).toBe(true);
    });

    test('a weaker aura counts only while it is the strongest one there', () => {
        const me = player('me', 100);
        const weak = player('weak', 40);
        const strong = player('strong', 120);
        const sim = simWith([me, weak, strong]);
        castBuffs(sim, weak, ready(FIERCE_AURA, 1));
        castBuffs(sim, strong, ready(FIERCE_AURA, 1));

        expect(ready(FIERCE_AURA, 1).shouldTrigger(1, me, null, [me, weak, strong], [])).toBe(false);
    });

    test('a level-scaled aura: a higher-level cast outranks the same melee level at level 1', () => {
        const me = player('me', 100);
        const ally = player('ally', 100);
        const sim = simWith([me, ally]);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1));

        expect(ready(FIERCE_AURA, 20).shouldTrigger(1, me, null, [me, ally], [])).toBe(true);
    });

    test('a monster aura: the wasp casts over a weaker aura from another monster', () => {
        const wasp = new Monster(WASP);
        const other = new Monster(WASP);
        const aura = wasp.abilities.find((a) => a?.hrid === FIERCE_AURA);
        expect(aura.level).toBeGreaterThan(1);
        const sim = simWith([], [wasp, other]);
        castBuffs(sim, other, ready(FIERCE_AURA, 1));
        expect(wasp.combatBuffs[FIERCE_UNIQUE]).toBeTruthy();
        aura.lastUsed = Number.MIN_SAFE_INTEGER;

        expect(aura.shouldTrigger(1, wasp, null, [wasp, other], [])).toBe(true);
        // And not once its own is up
        castBuffs(sim, wasp, aura, 2);
        aura.lastUsed = Number.MIN_SAFE_INTEGER;
        expect(aura.shouldTrigger(3, wasp, null, [wasp, other], [])).toBe(false);
    });
});

describe('all-allies rows', () => {
    const allies = (comparator, value = 0) => [new Trigger(ALL_ALLIES, FIERCE_CONDITION, comparator, value)];

    test('"is inactive" on all allies: units holding only a weaker aura count as without it', () => {
        const me = player('me', 100);
        const ally = player('ally', 50);
        const sim = simWith([me, ally]);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1));

        expect(ready(FIERCE_AURA, 1, allies(IS_INACTIVE)).shouldTrigger(1, me, null, [me, ally], [])).toBe(true);
        // An equal one on any ally holds it back
        const equal = player('equal', 100);
        castBuffs(simWith([equal]), equal, ready(FIERCE_AURA, 1));
        expect(ready(FIERCE_AURA, 1, allies(IS_INACTIVE)).shouldTrigger(1, me, null, [me, ally, equal], [])).toBe(
            false
        );
    });

    test('"is active" and "at least" read presence, as before', () => {
        const me = player('me', 100);
        const ally = player('ally', 50);
        const sim = simWith([me, ally]);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1));

        expect(ready(FIERCE_AURA, 1, allies(IS_ACTIVE)).shouldTrigger(1, me, null, [me, ally], [])).toBe(true);
        expect(ready(FIERCE_AURA, 1, allies(AT_LEAST, 2)).shouldTrigger(1, me, null, [me, ally], [])).toBe(true);
    });
});

describe('Puncture (a debuff with a negative boost on the targeted enemy)', () => {
    const PUNCTURE_UNIQUE = '/buff_uniques/puncture';
    const punctureRow = () => [
        new Trigger(TARGET, '/combat_trigger_conditions/puncture', IS_INACTIVE),
        new Trigger(TARGET, '/combat_trigger_conditions/current_hp', AT_LEAST, 1),
    ];
    const debuffOf = (level) => new Ability(PUNCTURE, level).abilityEffects[0].buffs[0];

    function setup() {
        const me = player('me');
        const ally = player('ally');
        const monster = new Monster(WASP);
        monster.combatDetails.currentHitpoints = 1000;
        return { me, ally, monster };
    }

    test('a weaker puncture from an ally: mine is cast', () => {
        const { me, ally, monster } = setup();
        expect(debuffOf(1).ratioBoost).toBeLessThan(0);
        monster.addBuff(debuffOf(1), 0, ally);
        expect(monster.combatBuffs[PUNCTURE_UNIQUE]).toBeTruthy();

        expect(ready(PUNCTURE, 30, punctureRow()).shouldTrigger(1, me, monster, [me, ally], [monster])).toBe(true);
    });

    test('an equal or stronger puncture: mine waits', () => {
        const { me, ally, monster } = setup();
        monster.addBuff(debuffOf(30), 0, ally);
        expect(ready(PUNCTURE, 30, punctureRow()).shouldTrigger(1, me, monster, [me, ally], [monster])).toBe(false);
        monster.addBuff(debuffOf(60), 0, ally);
        expect(ready(PUNCTURE, 30, punctureRow()).shouldTrigger(1, me, monster, [me, ally], [monster])).toBe(false);
    });

    test('my own puncture on it: mine waits', () => {
        const { me, ally, monster } = setup();
        monster.addBuff(debuffOf(30), 0, me);
        monster.addBuff(debuffOf(1), 0, ally);
        expect(ready(PUNCTURE, 30, punctureRow()).shouldTrigger(1, me, monster, [me, ally], [monster])).toBe(false);
    });
});

describe('the rule stays narrow', () => {
    test('a row on a buff this ability does not apply keeps the presence reading', () => {
        const me = player('me', 100);
        const ally = player('ally', 50);
        const sim = simWith([me, ally]);
        castBuffs(sim, ally, ready(FIERCE_AURA, 1));
        // Berserk gated on "my Fierce Aura is inactive": the weak aura is there, so the row is not met
        const berserk = ready(BERSERK, 1, [new Trigger(SELF, FIERCE_CONDITION, IS_INACTIVE)]);

        expect(berserk.shouldTrigger(1, me, null, [me, ally], [])).toBe(false);
    });

    test('a buff that scales with the cast damage keeps the presence reading', () => {
        const me = player('me');
        const ally = player('ally');
        me.addBuff(new Ability(BERSERK, 1).abilityEffects[0].buffs[0], 0, ally);
        // Same unique (berserk), weaker than a level-60 cast, but its value depends on what the cast would deal
        expect(ready(PER_DAMAGE, 60).shouldTrigger(1, me, null, [me], [])).toBe(false);
        // The plain Berserk at that level does count it as weaker
        expect(ready(BERSERK, 60).shouldTrigger(1, me, null, [me], [])).toBe(true);
    });

    test('a family condition (Toughness, four uniques) compares each of the cast own uniques', () => {
        const me = player('me');
        const ally = player('ally');
        for (const buff of new Ability(TOUGHNESS, 1).abilityEffects.flatMap((e) => e.buffs || [])) {
            me.addBuff(buff, 0, ally);
        }
        expect(ready(TOUGHNESS, 40).shouldTrigger(1, me, null, [me], [])).toBe(true);
        expect(ready(TOUGHNESS, 1).shouldTrigger(1, me, null, [me], [])).toBe(false);
    });

    test('a consumable row (no ability) keeps the presence reading', () => {
        const me = player('me');
        const ally = player('ally');
        me.addBuff(new Ability(BERSERK, 1).abilityEffects[0].buffs[0], 0, ally);
        const row = new Trigger(SELF, '/combat_trigger_conditions/berserk', IS_INACTIVE);
        expect(row.isActive(me, null, [me], [], 1)).toBe(false);
    });
});

/** A string folded to a 32-bit number (djb2), so a pinned value covers every hit the run recorded */
function checksum(text) {
    let hash = 5381;
    for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    return hash;
}

describe('a solo run, where every buff is the player own', () => {
    /**
     * @param {number} seed - RNG seed
     * @param {boolean} [testServer] - The test server's rules: Dragon Planet, a 15 s respawn that keeps buffs
     */
    function soloRun(seed, testServer = false) {
        const data = gameData();
        setGameData({
            ...data,
            dragonPlanetRules: testServer,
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
                                maxTotalStrength: 2,
                                spawns: [{ combatMonsterHrid: DUMMY, difficultyTier: 0, rate: 1, strength: 1 }],
                            },
                        },
                    },
                },
            },
            combatMonsterDetailMap: {
                [DUMMY]: {
                    experience: 50,
                    enrageTime: 300 * ONE_SECOND,
                    abilities: [],
                    combatDetails: {
                        staminaLevel: 40,
                        intelligenceLevel: 5,
                        attackLevel: 50,
                        meleeLevel: 50,
                        defenseLevel: 40,
                        rangedLevel: 1,
                        magicLevel: 1,
                        attackInterval: 3500000000,
                        combatStats: {
                            combatStyleHrids: ['/combat_styles/smash'],
                            damageType: '/damage_types/physical',
                            attackInterval: 0,
                        },
                    },
                },
            },
        });
        seedSimRng(seed);
        const zone = new Zone(ZONE_HRID, 0);
        const hero = Player.createFromDTO({
            hrid: 'player1',
            staminaLevel: 80,
            intelligenceLevel: 90,
            attackLevel: 80,
            meleeLevel: 80,
            defenseLevel: 70,
            rangedLevel: 1,
            magicLevel: 1,
            equipment: {},
            food: [null, null, null],
            drinks: [null, null, null],
            abilities: [
                { hrid: QUICK_AURA, level: 20, triggers: null },
                { hrid: FOCUS, level: 1, triggers: null },
                { hrid: BERSERK, level: 20, triggers: null },
                {
                    hrid: PUNCTURE,
                    level: 20,
                    triggers: [
                        {
                            dependencyHrid: TARGET,
                            conditionHrid: '/combat_trigger_conditions/puncture',
                            comparatorHrid: IS_INACTIVE,
                            value: 0,
                        },
                    ],
                },
            ],
            houseRooms: {},
            debuffOnLevelGap: 0,
        });
        hero.zoneBuffs = zone.buffs;
        hero.extraBuffs = [];
        const sim = new CombatSimulator([hero], zone);
        if (testServer) {
            sim.keepBuffsOnRespawn = true;
            sim.playerRespawnInterval = 15 * ONE_SECOND;
        }
        const result = sim.simulate(600 * ONE_SECOND);
        return {
            casts: result.abilityCasts.player1,
            manaUsed: result.manaUsed.player1,
            deaths: result.deaths,
            experience: result.experienceGained.player1,
            // Every hit and its damage, folded to one number
            attacks: checksum(JSON.stringify(result.attacks)),
        };
    }

    // Pinned from the engine before the rule (presence only). The aura reads its own running aura every 5 s while
    // the melee-level buff comes and goes, so its cast value moves above the aura it already has: reading that as
    // weaker doubles its casts (10) and moves every number below.
    test('casts, mana, kills and every hit are what they were before the rule', () => {
        expect(soloRun(7)).toEqual({
            casts: {
                [QUICK_AURA]: 5,
                [FOCUS]: 52,
                [BERSERK]: 15,
                [PUNCTURE]: 22,
            },
            manaUsed: {
                [QUICK_AURA]: 50,
                [FOCUS]: 0,
                [BERSERK]: 975,
                [PUNCTURE]: 1100,
            },
            deaths: { [DUMMY]: 13, player1: 1 },
            experience: {
                stamina: 100.33585053158218,
                intelligence: 100.33585053158218,
                attack: 100.33585053158218,
                melee: 315.34124452782976,
                defense: 100.33585053158218,
                ranged: 0,
                magic: 0,
            },
            attacks: 55821688,
        });
    });

    // The same, pinned from the engine before the rule, under the test server's rules: the caster's own aura is
    // kept through two deaths and a 15 s respawn and must still read as its own (11 aura casts without that).
    test('on the test server rules (buffs kept through a 15 s respawn) too', () => {
        expect(soloRun(7, true)).toEqual({
            casts: {
                [QUICK_AURA]: 5,
                [FOCUS]: 66,
                [BERSERK]: 18,
                [PUNCTURE]: 26,
            },
            manaUsed: {
                [QUICK_AURA]: 50,
                [FOCUS]: 0,
                [BERSERK]: 1170,
                [PUNCTURE]: 1300,
            },
            deaths: { [DUMMY]: 18, player1: 2 },
            experience: {
                stamina: 145.71497029393362,
                intelligence: 145.71497029393362,
                attack: 145.71497029393362,
                melee: 457.96133520950565,
                defense: 145.71497029393362,
                ranged: 0,
                magic: 0,
            },
            attacks: 1540716576,
        });
    });
});
