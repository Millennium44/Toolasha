/**
 * Server rules the game's developer listed (2026-12-06) that the engine had wrong, now applied on every server:
 * Promote's HP/MP carry-over, zero-cooldown abilities last in a player's cast order, Blaze (no Ability Damage, no
 * parry), the parry roll cap and a parry counter's stacks, auto-attack Overkill banked per hit, curse/weaken from
 * sources of different strength, Revive healing its maximum, and the half-second attack interval floor.
 *
 * Every test runs through the engine's real call (the cast, the swing, the stat rebuild), and each fails on the
 * engine as it was before the rule.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';
import Ability from './ability.js';
import CombatSimulator from './combat-simulator.js';
import CombatUtilities from './combat-utilities.js';
import AbilityCastEndEvent from './events/ability-cast-end-event.js';
import AutoAttackEvent from './events/auto-attack-event.js';
import { setGameData } from './game-data.js';
import Monster from './monster.js';
import Player from './player.js';
import { clearSimRng, random, seedSimRng } from './rng.js';
import Zone from './zone.js';

const ONE_SECOND = 1e9;
const ZONE_HRID = '/actions/combat/test_meadow';
const DUMMY_HRID = '/monsters/test_dummy';
const PROMOTIONS = ['/monsters/enchanted_rook', '/monsters/enchanted_knight', '/monsters/enchanted_bishop'];

const FIREBALL = '/abilities/test_fireball';
const WATER = '/abilities/test_water_strike';
const SLOW = '/abilities/test_slow';
const MID = '/abilities/test_mid';
const PROMOTE = '/abilities/test_promote';

afterEach(() => {
    clearSimRng();
    setGameData(null);
    vi.restoreAllMocks();
});

const NO_EFFECT = {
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
};

function abilityRecord(hrid, cooldown, effects) {
    return {
        hrid,
        isSpecialAbility: false,
        manaCost: 0,
        cooldownDuration: cooldown,
        castDuration: 0,
        abilityEffects: effects,
        defaultCombatTriggers: [],
    };
}

const DAMAGE = {
    ...NO_EFFECT,
    targetType: 'enemy',
    effectType: '/ability_effect_types/damage',
    combatStyleHrid: '/combat_styles/smash',
    damageType: '/damage_types/physical',
    baseDamageRatio: 1,
};

function monsterRecord(attackInterval = 3500000000) {
    return {
        experience: 10,
        enrageTime: 300 * ONE_SECOND,
        abilities: [],
        combatDetails: {
            staminaLevel: 10,
            intelligenceLevel: 100,
            attackLevel: 40,
            meleeLevel: 40,
            defenseLevel: 30,
            rangedLevel: 1,
            magicLevel: 1,
            attackInterval,
            combatStats: {
                combatStyleHrids: ['/combat_styles/smash'],
                damageType: '/damage_types/physical',
                attackInterval: 0,
            },
        },
    };
}

function install(dummyInterval) {
    setGameData({
        dragonPlanetRules: false,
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
                            spawns: [{ combatMonsterHrid: DUMMY_HRID, difficultyTier: 0, rate: 1, strength: 1 }],
                        },
                    },
                },
            },
        },
        combatMonsterDetailMap: {
            [DUMMY_HRID]: monsterRecord(dummyInterval),
            ...Object.fromEntries(PROMOTIONS.map((hrid) => [hrid, monsterRecord()])),
        },
        combatStyleDetailMap: {
            '/combat_styles/smash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 } },
            '/combat_styles/magic': { skillExpMap: { '/skills/magic': 1 } },
        },
        abilityDetailMap: {
            [FIREBALL]: abilityRecord(FIREBALL, 0, [DAMAGE]),
            [WATER]: abilityRecord(WATER, 0, [DAMAGE]),
            [SLOW]: abilityRecord(SLOW, 10 * ONE_SECOND, [DAMAGE]),
            [MID]: abilityRecord(MID, 5 * ONE_SECOND, [DAMAGE]),
            [PROMOTE]: abilityRecord(PROMOTE, 20 * ONE_SECOND, [
                { ...NO_EFFECT, targetType: 'self', effectType: '/ability_effect_types/promote' },
            ]),
        },
    });
}

function plainPlayer(hrid = 'player1') {
    return Player.createFromDTO({
        hrid,
        staminaLevel: 70,
        intelligenceLevel: 40,
        attackLevel: 70,
        meleeLevel: 70,
        defenseLevel: 60,
        rangedLevel: 1,
        magicLevel: 1,
        equipment: {},
        food: [null, null, null],
        drinks: [null, null, null],
        abilities: [null, null, null, null],
        houseRooms: {},
        debuffOnLevelGap: 0,
    });
}

/** A simulator with one player and `count` dummies, mid-fight at one second */
function fightSim({ count = 1, hp = 1e9, dummyInterval } = {}) {
    install(dummyInterval);
    const zone = new Zone(ZONE_HRID, 0);
    const player = plainPlayer();
    player.zoneBuffs = zone.buffs;
    player.extraBuffs = [];
    const sim = new CombatSimulator([player], zone);
    sim.reset();
    sim.simulationTime = ONE_SECOND;
    player.reset(sim.simulationTime);
    player.talismanMechanics = {};
    sim.enemies = Array.from({ length: count }, () => new Monster(DUMMY_HRID, 0));
    for (const enemy of sim.enemies) {
        enemy.reset(sim.simulationTime);
        enemy.combatDetails.currentHitpoints = hp;
        enemy.combatDetails.maxHitpoints = hp;
        enemy.combatDetails.smashEvasionRating = 1;
        enemy.combatDetails.combatStats.retaliation = 0;
        sim.simResult.updateTimeSpentAlive(enemy.hrid, true, sim.simulationTime);
    }
    player.combatDetails.smashAccuracyRating = 1e9;
    player.combatDetails.currentHitpoints = 1e9;
    player.combatDetails.maxHitpoints = 1e9;
    return { sim, player };
}

const ABILITY = { hrid: '/abilities/test_strike' };
const DAMAGE_EFFECT = {
    effectType: '/ability_effect_types/damage',
    targetType: 'enemy',
    combatStyleHrid: '/combat_styles/smash',
    damageType: '/damage_types/physical',
    bonusAccuracyRatio: 0,
    damageFlat: 0,
    damageRatio: 1,
    armorDamageRatio: 0,
    hpDrainRatio: 0,
    damageOverTimeRatio: 0,
    stunChance: 0,
    blindChance: 0,
    silenceChance: 0,
    pierceChance: 0,
    buffs: null,
};

function swing(sim, source) {
    sim.processAutoAttackEvent(new AutoAttackEvent(sim.simulationTime, source));
}

function spyProcessAttack() {
    vi.restoreAllMocks();
    const original = CombatUtilities.processAttack.bind(CombatUtilities);
    const calls = [];
    vi.spyOn(CombatUtilities, 'processAttack').mockImplementation((...args) => {
        const result = original(...args);
        calls.push({ source: args[0], target: args[1], effect: args[2], result });
        return result;
    });
    return calls;
}

describe('Promote carries the pawn hitpoints and mana percentages', () => {
    function promote(hpFraction, mpFraction) {
        const { sim } = fightSim({ hp: 1000 });
        const pawn = sim.enemies[0];
        pawn.combatDetails.currentHitpoints = Math.floor(hpFraction * 1000);
        pawn.combatDetails.maxHitpoints = 1000;
        pawn.combatDetails.maxManapoints = 200;
        pawn.combatDetails.currentManapoints = Math.floor(mpFraction * 200);
        const cast = new Ability(PROMOTE);
        cast.lastUsed = Number.MIN_SAFE_INTEGER;
        seedSimRng(5);
        sim.tryUseAbility(pawn, cast);
        const promoted = sim.enemies[0];
        expect(promoted).not.toBe(pawn);
        return promoted.combatDetails;
    }

    test('a pawn at 40% HP and 25% MP promotes into a monster at 40% and 25%', () => {
        const details = promote(0.4, 0.25);
        expect(details.currentHitpoints).toBe(Math.floor(0.4 * details.maxHitpoints));
        expect(details.currentManapoints).toBe(Math.floor(0.25 * details.maxManapoints));
        expect(details.currentManapoints).toBeGreaterThan(0);
    });

    test('a pawn at full health promotes into a full-health monster', () => {
        const details = promote(1, 1);
        expect(details.currentHitpoints).toBe(details.maxHitpoints);
        expect(details.currentManapoints).toBe(details.maxManapoints);
    });

    test('a pawn on its last hitpoint leaves a monster on at least one', () => {
        const { sim } = fightSim({ hp: 1000 });
        const pawn = sim.enemies[0];
        pawn.combatDetails.currentHitpoints = 1;
        pawn.combatDetails.maxHitpoints = 1000000;
        const cast = new Ability(PROMOTE);
        cast.lastUsed = Number.MIN_SAFE_INTEGER;
        seedSimRng(5);
        sim.tryUseAbility(pawn, cast);
        expect(sim.enemies[0].combatDetails.currentHitpoints).toBeGreaterThanOrEqual(1);
    });

    test('the replacement starts with fresh cooldowns', () => {
        const { sim } = fightSim({ hp: 1000 });
        const pawn = sim.enemies[0];
        const cast = new Ability(PROMOTE);
        cast.lastUsed = Number.MIN_SAFE_INTEGER;
        pawn.abilities = [cast];
        seedSimRng(5);
        sim.tryUseAbility(pawn, cast);
        expect(sim.enemies[0].abilities).not.toContain(cast);
    });
});

describe('abilities with no cooldown go last in a player cast order', () => {
    function firstCast(player, enemyList) {
        const { sim } = enemyList;
        sim.eventQueue.clear();
        sim.addNextAttackEvent(player);
        return sim.eventQueue.getByTypeAndSource(AbilityCastEndEvent.type, player)?.ability.hrid;
    }

    function setup(hrids) {
        const fight = fightSim();
        const { player } = fight;
        player.abilities = hrids.map((hrid) => (hrid ? new Ability(hrid) : null));
        player.reset(fight.sim.simulationTime);
        return { fight, player };
    }

    test('a no-cooldown ability in slot 1 waits behind every ability with a cooldown', () => {
        const { fight, player } = setup([FIREBALL, SLOW, MID, null]);
        expect(firstCast(player, fight)).toBe(SLOW);
        player.abilities[1].lastUsed = fight.sim.simulationTime;
        expect(firstCast(player, fight)).toBe(MID);
        player.abilities[2].lastUsed = fight.sim.simulationTime;
        expect(firstCast(player, fight)).toBe(FIREBALL);
    });

    test('no-cooldown abilities keep their own order, and empty slots do not matter', () => {
        const { fight, player } = setup([WATER, null, FIREBALL, SLOW]);
        expect(firstCast(player, fight)).toBe(SLOW);
        player.abilities[3].lastUsed = fight.sim.simulationTime;
        expect(firstCast(player, fight)).toBe(WATER);
    });

    test('a bar of cooldown abilities keeps its slot order', () => {
        const { fight, player } = setup([MID, SLOW, null, null]);
        expect(firstCast(player, fight)).toBe(MID);
    });

    test('a monster keeps its own order, no-cooldown ability first', () => {
        const fight = fightSim();
        const monster = fight.sim.enemies[0];
        monster.abilities = [new Ability(FIREBALL), new Ability(SLOW)];
        for (const ability of monster.abilities) ability.lastUsed = Number.MIN_SAFE_INTEGER;
        expect(firstCast(monster, fight)).toBe(FIREBALL);
    });
});

describe('Blaze', () => {
    function damageDealt(effect, abilityDamage) {
        const { sim, player } = fightSim();
        player.combatDetails.combatStats.abilityDamage = abilityDamage;
        seedSimRng(21);
        const calls = spyProcessAttack();
        sim.processAbilityDamageEffect(player, ABILITY, effect);
        return calls[0].result.damageDone;
    }

    test('gets no Ability Damage bonus; an ordinary ability still does', () => {
        const plain = damageDealt(DAMAGE_EFFECT, 0);
        const boosted = damageDealt(DAMAGE_EFFECT, 1);
        expect(boosted).toBeGreaterThan(plain);
        expect(damageDealt({ ...DAMAGE_EFFECT, isBlaze: true }, 1)).toBe(plain);
    });

    test('a Blaze proc from a real cast is tagged, and the cast ability is not', () => {
        const { sim, player } = fightSim();
        player.combatDetails.combatStats.blaze = 1;
        const cast = new Ability(SLOW);
        cast.lastUsed = Number.MIN_SAFE_INTEGER;
        seedSimRng(2);
        const seen = [];
        const original = sim.processAbilityDamageEffect.bind(sim);
        vi.spyOn(sim, 'processAbilityDamageEffect').mockImplementation((source, ability, effect) => {
            seen.push({ hrid: ability.hrid, isBlaze: effect.isBlaze === true });
            return original(source, ability, effect);
        });
        sim.tryUseAbility(player, cast);
        expect(seen).toContainEqual({ hrid: 'blaze', isBlaze: true });
        expect(seen).toContainEqual({ hrid: SLOW, isBlaze: false });
    });

    test('cannot be parried; an ordinary cast can', () => {
        const run = (effect) => {
            const { sim, player } = fightSim({ hp: 1e6 });
            sim.enemies[0].combatDetails.combatStats.parry = 1;
            seedSimRng(8);
            sim.processAbilityDamageEffect(player, ABILITY, effect);
            return sim.enemies[0].combatDetails.currentHitpoints;
        };
        expect(run(DAMAGE_EFFECT)).toBe(1e6);
        expect(run({ ...DAMAGE_EFFECT, isBlaze: true })).toBeLessThan(1e6);
    });
});

describe('Parry', () => {
    const holder = (parry) => ({ combatDetails: { currentHitpoints: 100, combatStats: { parry } } });

    test('at most five holders roll per attack', () => {
        seedSimRng(31);
        const eight = Array.from({ length: 8 }, () => holder(0.2));
        let parried = 0;
        const trials = 40000;
        for (let i = 0; i < trials; i++) {
            if (CombatSimulator.prototype.checkParry.call({}, eight)) parried++;
        }
        expect(Math.abs(parried / trials - (1 - 0.8 ** 5))).toBeLessThan(0.01);
    });

    test('an explicit cap still wins', () => {
        seedSimRng(32);
        const three = [holder(1), holder(1), holder(1)];
        expect(CombatSimulator.prototype.checkParry.call({}, three, 0)).toBeUndefined();
    });

    test('a parry counter on an auto attack adds no curse, fury or weaken stacks', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        enemy.combatDetails.combatStats.parry = 1;
        enemy.combatDetails.combatStats.curse = 0.1;
        enemy.combatDetails.combatStats.fury = 0.1;
        enemy.combatDetails.smashAccuracyRating = 1e9;
        player.combatDetails.smashEvasionRating = 1;
        player.combatDetails.combatStats.weaken = 0.1;
        seedSimRng(4);
        const calls = spyProcessAttack();
        swing(sim, player);
        // The enemy parried: its counter is the one attack, aimed at the player
        expect(calls).toHaveLength(1);
        expect(calls[0].source).toBe(enemy);
        expect(calls[0].target).toBe(player);
        expect(sim.eventQueue.getByTypeAndSource('curseExpiration', player)).toBeNull();
        expect(sim.eventQueue.getByTypeAndSource('weakenExpiration', enemy)).toBeNull();
        expect(player.combatBuffs['/buff_uniques/curse']).toBeUndefined();
        expect(enemy.combatBuffs['/buff_uniques/weaken']).toBeUndefined();
        expect(enemy.furyAmount).toBe(0);
    });

    test('an ordinary swing still curses and builds fury', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        player.combatDetails.combatStats.curse = 0.1;
        player.combatDetails.combatStats.fury = 0.1;
        seedSimRng(4);
        swing(sim, player);
        expect(enemy.combatBuffs['/buff_uniques/curse']).toBeDefined();
        expect(player.furyAmount).toBe(1);
    });
});

describe('auto attack Overkill is banked per hit', () => {
    function pierceSwing() {
        const { sim, player } = fightSim({ count: 2, hp: 1e9 });
        sim.enemies[0].combatDetails.currentHitpoints = 1;
        player.talismanMechanics = { overkill: 1 };
        player.combatDetails.combatStats.pierce = 1;
        player.combatDetails.combatStats.criticalRate = 0;
        seedSimRng(13);
        swing(sim, player);
        return { player, second: sim.enemies[1] };
    }

    test('a pierced second target takes what the first carried past its last hitpoint', () => {
        const withOverkill = pierceSwing();
        // The same swing without the mechanic, to read the plain hit
        const { sim, player } = fightSim({ count: 2, hp: 1e9 });
        sim.enemies[0].combatDetails.currentHitpoints = 1;
        player.combatDetails.combatStats.pierce = 1;
        player.combatDetails.combatStats.criticalRate = 0;
        seedSimRng(13);
        swing(sim, player);
        const plain = 1e9 - sim.enemies[1].combatDetails.currentHitpoints;
        const boosted = 1e9 - withOverkill.second.combatDetails.currentHitpoints;
        expect(boosted).toBeGreaterThan(plain);
        // Spent on the second hit, nothing left over
        expect(withOverkill.player.overkillStore).toBe(0);
    });

    test('a single-target auto that kills banks the overkill for the next swing', () => {
        const { sim, player } = fightSim({ count: 1, hp: 1e9 });
        sim.enemies[0].combatDetails.currentHitpoints = 1;
        player.talismanMechanics = { overkill: 1 };
        seedSimRng(13);
        swing(sim, player);
        expect(player.overkillStore).toBeGreaterThan(0);
    });
});

describe('curse and weaken from sources of different strength', () => {
    const curseOn = (enemy) => enemy.combatDetails.combatStats.damageTaken;

    function twoPlayers() {
        const fight = fightSim({ hp: 1e9 });
        const second = plainPlayer('player2');
        second.zoneBuffs = fight.player.zoneBuffs;
        second.extraBuffs = [];
        fight.sim.players.push(second);
        second.reset(fight.sim.simulationTime);
        second.talismanMechanics = {};
        second.combatDetails.smashAccuracyRating = 1e9;
        second.combatDetails.currentHitpoints = 1e9;
        second.combatDetails.maxHitpoints = 1e9;
        return { ...fight, second };
    }

    test('a stronger source landing on a weaker stack gives max(existing, min(existing + hit, 5 hit))', () => {
        const { sim, player, second } = twoPlayers();
        const enemy = sim.enemies[0];
        player.combatDetails.combatStats.curse = 0.02;
        second.combatDetails.combatStats.curse = 0.1;
        seedSimRng(6);
        for (let i = 0; i < 3; i++) swing(sim, player);
        expect(curseOn(enemy)).toBeCloseTo(0.06, 9);
        swing(sim, second);
        expect(curseOn(enemy)).toBeCloseTo(0.16, 9);
    });

    test('a weaker source landing on a stronger stack leaves it alone', () => {
        const { sim, player, second } = twoPlayers();
        const enemy = sim.enemies[0];
        player.combatDetails.combatStats.curse = 0.1;
        second.combatDetails.combatStats.curse = 0.02;
        seedSimRng(6);
        for (let i = 0; i < 3; i++) swing(sim, player);
        swing(sim, second);
        expect(curseOn(enemy)).toBeCloseTo(0.3, 9);
    });

    test('one source climbs one hit at a time and stops at five', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        player.combatDetails.combatStats.curse = 0.02;
        seedSimRng(6);
        const seen = [];
        for (let i = 0; i < 7; i++) {
            swing(sim, player);
            seen.push(curseOn(enemy));
        }
        expect(seen.map((value) => Math.round(value * 100))).toEqual([2, 4, 6, 8, 10, 10, 10]);
    });

    test('weaken combines the same way', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        enemy.combatDetails.smashAccuracyRating = 1e9;
        player.combatDetails.smashEvasionRating = 1;
        const ratio = () => enemy.combatBuffs['/buff_uniques/weaken'].ratioBoost;
        seedSimRng(6);
        player.combatDetails.combatStats.weaken = 0.02;
        for (let i = 0; i < 3; i++) swing(sim, enemy);
        expect(ratio()).toBeCloseTo(-0.06, 9);
        player.combatDetails.combatStats.weaken = 0.1;
        swing(sim, enemy);
        expect(ratio()).toBeCloseTo(-0.16, 9);
        for (let i = 0; i < 8; i++) swing(sim, enemy);
        expect(ratio()).toBeCloseTo(-0.5, 9);
    });
});

describe('Revive heals its maximum', () => {
    function revive() {
        const source = { combatDetails: { combatStats: { healingAmplify: 0 }, magicMaxDamage: 100 } };
        const effect = { combatStyleHrid: '/combat_styles/magic', damageFlat: 10, damageRatio: 1 };
        const healed = [];
        const target = {
            combatDetails: { currentManapoints: 0, maxManapoints: 5 },
            addHitpoints: (amount) => {
                healed.push(amount);
                return amount;
            },
            clearCCStatuses: () => {},
        };
        CombatUtilities.processRevive(source, effect, target);
        return healed;
    }

    test('the whole range is one value, and no random number is drawn', () => {
        seedSimRng(77);
        const first = random();
        seedSimRng(77);
        expect(revive()).toEqual([110]);
        expect(random()).toBe(first);
    });
});

describe('the attack interval never falls below half a second', () => {
    test('a monster with a 0.2 s interval swings every 0.5 s', () => {
        const { sim } = fightSim({ dummyInterval: 0.2 * ONE_SECOND });
        expect(sim.enemies[0].combatDetails.combatStats.attackInterval).toBe(0.5 * ONE_SECOND);
    });

    test('a normal interval is untouched', () => {
        const { sim } = fightSim({ dummyInterval: 3 * ONE_SECOND });
        expect(sim.enemies[0].combatDetails.combatStats.attackInterval).toBeCloseTo(
            (3 * ONE_SECOND) / (1 + 40 / 2000),
            3
        );
    });

    test('a player stacking attack speed past the floor stops at half a second', () => {
        const { player, sim } = fightSim();
        player.addBuff(
            {
                uniqueHrid: '/buff_uniques/test_speed',
                typeHrid: '/buff_types/attack_speed',
                ratioBoost: 9,
                ratioBoostLevelBonus: 0,
                flatBoost: 0,
                flatBoostLevelBonus: 0,
                duration: 1000 * ONE_SECOND,
            },
            sim.simulationTime,
            player
        );
        expect(player.combatDetails.combatStats.attackInterval).toBe(0.5 * ONE_SECOND);
    });
});

describe('review follow-ups', () => {
    test('a unit put down by thorns on its own pierced swing keeps no stored Overkill', () => {
        const { sim, player } = fightSim({ count: 2, hp: 1e9 });
        player.talismanMechanics = { overkill: 1 };
        player.combatDetails.combatStats.pierce = 1;
        player.combatDetails.currentHitpoints = 1;
        sim.enemies[0].combatDetails.currentHitpoints = 1;
        sim.enemies[0].combatDetails.combatStats.physicalThorns = 50;
        sim.enemies[0].combatDetails.defensiveMaxDamage = 1e6;
        seedSimRng(14);
        swing(sim, player);
        expect(player.combatDetails.currentHitpoints).toBe(0);
        expect(player.overkillStore).toBe(0);
    });

    test('a monster killed by thorns on its own killing blow keeps no stored Overkill', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        enemy.talismanMechanics = { overkill: 1 };
        enemy.combatDetails.smashAccuracyRating = 1e9;
        enemy.combatDetails.currentHitpoints = 5;
        player.combatDetails.smashEvasionRating = 1;
        player.combatDetails.currentHitpoints = 1;
        player.combatDetails.combatStats.physicalThorns = 50;
        player.combatDetails.defensiveMaxDamage = 1e6;
        seedSimRng(14);
        swing(sim, enemy);
        expect(enemy.combatDetails.currentHitpoints).toBe(0);
        expect(enemy.overkillStore).toBe(0);
    });

    test('a single source stacking one per-hit value equals perHit times the count, to the bit', () => {
        for (const perHit of [0.1, 0.07, 0.0173, 0.3]) {
            const { sim, player } = fightSim({ hp: 1e9 });
            player.combatDetails.combatStats.curse = perHit;
            seedSimRng(6);
            for (let n = 1; n <= 7; n++) {
                swing(sim, player);
                expect(sim.enemies[0].combatDetails.combatStats.damageTaken).toBe(perHit * Math.min(n, 5));
            }
        }
    });

    test('curse expiry resets the accumulated value: the next hit starts fresh, whatever the old strength', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        player.combatDetails.combatStats.curse = 0.1;
        seedSimRng(6);
        for (let i = 0; i < 3; i++) swing(sim, player);
        const event = sim.eventQueue.getByTypeAndSource('curseExpiration', enemy);
        sim.simulationTime = event.time;
        sim.eventQueue.clearByTypeAndSource('curseExpiration', enemy);
        sim.processCurseExpirationEvent(event);
        expect(enemy.combatDetails.combatStats.damageTaken).toBe(0);
        player.combatDetails.combatStats.curse = 0.02;
        swing(sim, player);
        expect(enemy.combatDetails.combatStats.damageTaken).toBe(0.02);
    });

    test('weaken expiry resets the accumulated value', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        enemy.combatDetails.smashAccuracyRating = 1e9;
        player.combatDetails.smashEvasionRating = 1;
        player.combatDetails.combatStats.weaken = 0.1;
        seedSimRng(6);
        for (let i = 0; i < 3; i++) swing(sim, enemy);
        const event = sim.eventQueue.getByTypeAndSource('weakenExpiration', enemy);
        sim.simulationTime = event.time;
        sim.eventQueue.clearByTypeAndSource('weakenExpiration', enemy);
        sim.processWeakenExpirationEvent(event);
        expect(enemy.combatBuffs['/buff_uniques/weaken']).toBeUndefined();
        player.combatDetails.combatStats.weaken = 0.02;
        swing(sim, enemy);
        expect(enemy.combatBuffs['/buff_uniques/weaken'].ratioBoost).toBe(-0.02);
    });

    test('a cleared and respawned unit starts its curse fresh', () => {
        const { sim, player } = fightSim({ hp: 1e9 });
        const enemy = sim.enemies[0];
        player.combatDetails.combatStats.curse = 0.1;
        seedSimRng(6);
        for (let i = 0; i < 3; i++) swing(sim, player);
        sim.eventQueue.clearEventsForUnit(enemy);
        enemy.reset(sim.simulationTime);
        enemy.combatDetails.currentHitpoints = 1e9;
        enemy.combatDetails.maxHitpoints = 1e9;
        enemy.combatDetails.smashEvasionRating = 1;
        swing(sim, player);
        expect(enemy.combatDetails.combatStats.damageTaken).toBe(0.1);
    });

    test('a pawn at 0 hitpoints cannot promote, so nothing replaces it', () => {
        const { sim } = fightSim({ hp: 1000 });
        const pawn = sim.enemies[0];
        pawn.combatDetails.currentHitpoints = 0;
        pawn.combatDetails.maxHitpoints = 1000;
        const cast = new Ability(PROMOTE);
        cast.lastUsed = Number.MIN_SAFE_INTEGER;
        seedSimRng(5);
        expect(sim.tryUseAbility(pawn, cast)).toBe(false);
        expect(sim.enemies[0]).toBe(pawn);
    });

    test('current reading: a cast whose first target is missed leaves its Overkill to the first hit that lands', () => {
        const { sim, player } = fightSim({ count: 2, hp: 1e9 });
        player.talismanMechanics = { overkill: 1 };
        player.overkillStore = 500;
        player.combatDetails.combatStats.criticalRate = 0;
        sim.enemies[0].combatDetails.smashEvasionRating = 1e15;
        seedSimRng(3);
        const calls = spyProcessAttack();
        sim.processAbilityDamageEffect(player, ABILITY, { ...DAMAGE_EFFECT, targetType: 'allEnemies' });
        expect(calls[0].result.didHit).toBe(false);
        expect(calls[1].result.didHit).toBe(true);
        expect(calls[1].result.damageDone).toBeGreaterThanOrEqual(500);
        expect(player.overkillStore).toBe(0);
    });
});
