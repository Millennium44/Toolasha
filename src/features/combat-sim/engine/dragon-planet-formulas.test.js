/**
 * The Dragon Planet combat formulas (2026-12-04 test-server patch), with the random draws pinned so each figure
 * is exact. Numbers from the fits in the dragon-patch notes: Shield Bash L200 with smash max 1433 and Overall
 * Resistance 456.9 into armor 90 lands at most 1411.2 (1412 seen); a level-1 breath from Attack 270 into OR 263
 * peaks at 308.5, and with Dragon Scale Coffee (300 x 1.2 = 360) at 154.9.
 */

import { describe, test, expect, afterEach, beforeEach, vi } from 'vitest';

const rolls = vi.hoisted(() => ({ queue: [], fallback: 0 }));
vi.mock('./rng.js', async (importOriginal) => ({
    ...(await importOriginal()),
    random: () => (rolls.queue.length > 0 ? rolls.queue.shift() : rolls.fallback),
}));

import Ability from './ability.js';
import CombatSimulator from './combat-simulator.js';
import CombatUtilities from './combat-utilities.js';
import { EXPOSED_BUFF_TYPE } from './combat-unit.js';
import { setGameData } from './game-data.js';
import Monster from './monster.js';
import Player from './player.js';
import { getSimWarnings, resetSimWarnings } from './sim-warnings.js';
import Zone from './zone.js';
import { BRUTE, DRAGON, ELDER, ONE_SECOND, SKY, THORN, ZONE_HRID, gameData, tank } from './dragon-planet.fixture.js';

function install(options) {
    setGameData(gameData(options));
}

function setTotals(unit, armor, water = armor, nature = armor, fire = armor) {
    unit.combatDetails.totalArmor = armor;
    unit.combatDetails.totalWaterResistance = water;
    unit.combatDetails.totalNatureResistance = nature;
    unit.combatDetails.totalFireResistance = fire;
}

function readyTank(options) {
    const player = tank(Player, options);
    player.generatePermanentBuffs();
    player.reset(0);
    return player;
}

function monster(hrid) {
    const unit = new Monster(hrid, 0);
    unit.reset(0);
    return unit;
}

function simWith(players, enemies) {
    const zone = new Zone(ZONE_HRID, 0);
    const sim = new CombatSimulator(players, zone);
    sim.enemies = enemies;
    sim.simulationTime = 0;
    return sim;
}

beforeEach(() => {
    rolls.queue = [];
    rolls.fallback = 0;
    resetSimWarnings();
});

afterEach(() => {
    setGameData(null);
    vi.restoreAllMocks();
});

describe('Overall Resistance', () => {
    test('is the mean of armor and the mean of the three elemental resistances', () => {
        install({ rules: true });
        const unit = monster(BRUTE);
        setTotals(unit, 90, 30, 60, 90);
        expect(CombatUtilities.overallResistance(unit)).toBe(75);
    });
});

describe('Shield Bash', () => {
    function bash(rules) {
        install({ rules });
        const player = readyTank();
        player.combatDetails.smashMaxDamage = 1433;
        setTotals(player, 456.9);
        player.combatDetails.combatStats.physicalAmplify = 0;
        player.combatDetails.combatStats.criticalRate = 0;
        const target = monster(BRUTE);
        setTotals(target, 90);
        const ability = new Ability('/abilities/shield_bash', 200);
        const spy = vi.spyOn(CombatUtilities, 'randomInt');
        const result = CombatUtilities.processAttack(player, target, ability.abilityEffects[0]);
        return { max: spy.mock.calls[0][1], result };
    }

    test('new rules: the fit, L200 smash max 1433 and OR 456.9 into armor 90, at most 1411.2', () => {
        const { max, result } = bash(true);
        // (10 + 19.9) + 0.897 x 1433 + 2.99 x 456.9, before the target's armor
        expect(max).toBeCloseTo(29.9 + 0.897 * 1433 + 2.99 * 456.9, 6);
        expect((max * 100) / 190).toBeCloseTo(1411.2, 0);
        expect(result.didHit).toBe(true);
        expect(result.damageDone).toBeLessThanOrEqual(1412);
    });

    test('flag off: no Overall Resistance term (the test-server data has no armor term left)', () => {
        const { max } = bash(false);
        expect(max).toBeCloseTo(29.9 + 0.897 * 1433, 6);
    });

    test('pre-patch data under the new rules: the old armor term, nothing added and no NaN', () => {
        install({ live: true, rules: true });
        const player = readyTank();
        player.combatDetails.combatStats.criticalRate = 0;
        const ability = new Ability('/abilities/shield_bash', 60);
        expect(ability.abilityEffects[0].overallResistanceDamageRatio).toBeUndefined();
        const target = monster(BRUTE);
        const spy = vi.spyOn(CombatUtilities, 'randomInt');
        CombatUtilities.processAttack(player, target, ability.abilityEffects[0]);
        const max = spy.mock.calls[0][1];
        const expected =
            (1 + player.combatDetails.combatStats.physicalAmplify) *
            (ability.abilityEffects[0].damageRatio * player.combatDetails.smashMaxDamage +
                ability.abilityEffects[0].damageFlat +
                ability.abilityEffects[0].armorDamageRatio * player.combatDetails.totalArmor);
        expect(max).toBeCloseTo(expected, 9);
    });

    test('grants +0.2 x damage dealt to armor and every resistance for 10 s, and none on a miss', () => {
        install({ rules: true });
        const player = readyTank();
        const target = monster(BRUTE);
        const sim = simWith([player], [target]);
        const bashAbility = player.abilities[1];
        const armorBefore = player.combatDetails.totalArmor;

        rolls.fallback = 0; // no crit (rate 0.2 reads 0 < 0.2 as a crit, so set it off), every roll at the bottom, a hit
        player.combatDetails.combatStats.criticalRate = 0;
        sim.tryUseAbility(player, bashAbility);
        const dealt = Number(Object.keys(sim.simResult.attacks.tank[BRUTE]['/abilities/shield_bash'])[0]);
        expect(dealt).toBeGreaterThan(0);
        const buff = player.combatBuffs['/buff_uniques/shield_bash_armor'];
        expect(buff.flatBoost).toBeCloseTo(0.2 * dealt, 9);
        expect(buff.duration).toBe(10 * ONE_SECOND);
        expect(player.combatBuffs['/buff_uniques/shield_bash_fire_resistance'].flatBoost).toBeCloseTo(0.2 * dealt, 9);
        expect(player.combatDetails.totalArmor).toBeCloseTo(armorBefore + 0.2 * dealt, 9);

        // A miss a battle later: the buff from the hit is what stays
        const missPlayer = readyTank({ hrid: 'miss' });
        const missSim = simWith([missPlayer], [monster(BRUTE)]);
        missPlayer.combatDetails.combatStats.criticalRate = 0;
        rolls.fallback = 0.999999;
        missSim.tryUseAbility(missPlayer, missPlayer.abilities[1]);
        expect(missPlayer.combatBuffs['/buff_uniques/shield_bash_armor']).toBeUndefined();
    });

    test("a weaker bash replaces the wearer's own stronger buff (one instance per source)", () => {
        install({ rules: true });
        const player = readyTank();
        const sim = simWith([player], [monster(BRUTE)]);
        const bash = player.abilities[1];
        const effect = bash.abilityEffects.find((e) => e.buffs);
        const armorBase = player.combatDetails.totalArmor;
        sim.processAbilityBuffEffect(player, bash, effect, 1000);
        expect(player.combatBuffs['/buff_uniques/shield_bash_armor'].flatBoost).toBeCloseTo(200, 9);
        sim.simulationTime = 3 * ONE_SECOND;
        sim.processAbilityBuffEffect(player, bash, effect, 100);
        expect(player.combatBuffs['/buff_uniques/shield_bash_armor'].flatBoost).toBeCloseTo(20, 9);
        expect(player.buffSources.get('/buff_uniques/shield_bash_armor')).toHaveLength(1);
        expect(player.combatDetails.totalArmor).toBeCloseTo(armorBase + 20, 9);
    });

    test('flag off: the per-damage buff is the data value as it stood before the patch was built', () => {
        install({ rules: false });
        const player = readyTank();
        const sim = simWith([player], [monster(BRUTE)]);
        player.combatDetails.combatStats.criticalRate = 0;
        sim.tryUseAbility(player, player.abilities[1]);
        expect(player.combatBuffs['/buff_uniques/shield_bash_armor'].flatBoost).toBe(0.2);
    });
});

describe('one buff instance per applying unit, through the engine (developer, 2026-12-05)', () => {
    const WEAKEN = '/buff_uniques/weaken';

    function holder(hrid, weaken) {
        const unit = readyTank({ hrid });
        unit.combatDetails.maxHitpoints = 1e9;
        unit.combatDetails.currentHitpoints = 1e9;
        unit.combatDetails.combatStats.weaken = weaken;
        return unit;
    }

    test("weaken: an attacker hitting two holders carries one weaken per holder; a holder's repeat replaces its own", () => {
        install({ rules: false });
        const attacker = monster(BRUTE);
        const a = holder('a', 0.05);
        const b = holder('b', 0.1);
        const sim = simWith([a, b], [attacker]);
        // Only one holder alive at a time, so the auto attack's threat roll has one target
        const autoAttackOn = (unit) => {
            sim.players = [unit];
            sim.processAutoAttackEvent({ source: attacker });
        };

        autoAttackOn(a); // stack 1: a's weaken 0.05 x 1
        autoAttackOn(b); // stack 2: max(0.05, min(0.05 + 0.1, 0.1 x 5)) = 0.15 (dev rule 2026-12-06)
        let instances = attacker.buffSources.get(WEAKEN);
        expect(instances).toHaveLength(2);
        expect(attacker.combatBuffs[WEAKEN].ratioBoost).toBeCloseTo(-0.15, 9);

        autoAttackOn(a); // stack 3: max(0.15, min(0.15 + 0.05, 0.25)) = 0.2 replaces a's 0.05, b's 0.15 stays
        instances = attacker.buffSources.get(WEAKEN);
        expect(instances.map((buff) => buff.ratioBoost).sort((x, y) => x - y)).toEqual([
            expect.closeTo(-0.2, 9),
            expect.closeTo(-0.15, 9),
        ]);
        expect(attacker.combatBuffs[WEAKEN].ratioBoost).toBeCloseTo(-0.2, 9);
    });

    test('an aura cast by two party members on one ally: two instances, one effective buff, not counted twice', () => {
        install({ rules: false });
        const first = readyTank({ hrid: 'first' });
        const second = readyTank({ hrid: 'second' });
        const ally = readyTank({ hrid: 'ally' });
        const sim = simWith([first, second, ally], [monster(BRUTE)]);
        const HRID = '/buff_uniques/test_speed_aura';
        const aura = (ratioBoost) => ({
            targetType: 'allAllies',
            buffs: [
                {
                    uniqueHrid: HRID,
                    typeHrid: '/buff_types/attack_speed',
                    ratioBoost,
                    ratioBoostLevelBonus: 0,
                    flatBoost: 0,
                    flatBoostLevelBonus: 0,
                    duration: 30 * ONE_SECOND,
                },
            ],
        });
        const ability = { hrid: '/abilities/test_speed_aura', isSpecialAbility: false };
        const intervalBefore = ally.combatDetails.combatStats.attackInterval;

        sim.processAbilityBuffEffect(first, ability, aura(0.2));
        sim.simulationTime = 1 * ONE_SECOND;
        sim.processAbilityBuffEffect(second, ability, aura(0.1));

        expect(ally.buffSources.get(HRID)).toHaveLength(2);
        expect(Object.keys(ally.combatBuffs).filter((key) => key === HRID)).toHaveLength(1);
        expect(ally.combatBuffs[HRID].ratioBoost).toBe(0.2);
        expect(ally.combatDetails.combatStats.attackInterval).toBeCloseTo(intervalBefore / 1.2, 6);

        // The stronger caster's lapses; the other's holds for its own time
        ally.removeExpiredBuffs(30 * ONE_SECOND);
        expect(ally.combatBuffs[HRID].ratioBoost).toBe(0.1);
        ally.removeExpiredBuffs(31 * ONE_SECOND);
        expect(ally.combatBuffs[HRID]).toBeUndefined();
    });
});

describe('Dragonbreath', () => {
    function breath(rules, { dbr = 0, damageTaken = 0, queue } = {}) {
        install({ rules });
        const dragon = monster(DRAGON);
        expect(dragon.combatDetails.attackLevel).toBe(270);
        const target = readyTank();
        setTotals(target, 263);
        if (dbr > 0) {
            target.addBuff(
                {
                    uniqueHrid: '/buff_uniques/dragon_scale_coffee',
                    typeHrid: '/buff_types/dragonbreath_resistance',
                    ratioBoost: 0,
                    flatBoost: dbr,
                    duration: 300 * ONE_SECOND,
                },
                0
            );
            setTotals(target, 263);
        }
        if (damageTaken > 0) {
            // An Elder Dragon's Maim, the way the engine carries any damage_taken debuff
            target.addBuff(
                {
                    uniqueHrid: '/buff_uniques/maim',
                    typeHrid: '/buff_types/damage_taken',
                    ratioBoost: 0,
                    flatBoost: damageTaken,
                    duration: 12 * ONE_SECOND,
                },
                0
            );
            setTotals(target, 263);
        }
        const hpBefore = target.combatDetails.currentHitpoints;
        rolls.queue = [...queue];
        const ability = new Ability('/abilities/dragonbreath', 1);
        const result = CombatUtilities.processAttack(dragon, target, ability.abilityEffects[0]);
        return { result, taken: hpBefore - target.combatDetails.currentHitpoints };
    }

    test('peaks at 4 x (10 + 270) x 100 / (100 + 263) = 308.5, rounded up; the floor is half that', () => {
        expect((4 * 280 * 100) / 363).toBeCloseTo(308.54, 2);
        expect(breath(true, { queue: [0, 1 - 1e-12] }).taken).toBe(309);
        expect(breath(true, { queue: [0, 0] }).taken).toBe(155); // ceil(154.27)
    });

    test('Dragonbreath Resistance (coffee 300 x 1.2 = 360) adds to OR in the divisor: 154.9 at most', () => {
        expect((4 * 280 * 100) / (363 + 360)).toBeCloseTo(154.9, 1);
        expect(breath(true, { dbr: 360, queue: [0, 1 - 1e-12] }).taken).toBe(155);
        expect(breath(true, { dbr: 360, queue: [0, 0] }).taken).toBe(78); // ceil(77.45)
    });

    test('damage taken (Maim L40, +11.12%) raises the breath like any hit: 309 becomes 343 at most', () => {
        // Measured live 2026-12-05: Elder breath hits of 537 and 511 against a 485 ceiling, each with the
        // Elder's Maim L40 (0.08 + 0.0008 x 39) on the player; no hit without a debuff passed the ceiling
        const dt = 0.08 + 0.0008 * 39;
        expect(((4 * 280 * 100) / 363) * (1 + dt)).toBeCloseTo(342.85, 2);
        expect(breath(true, { damageTaken: dt, queue: [0, 1 - 1e-12] }).taken).toBe(343);
        expect(breath(true, { damageTaken: dt, queue: [0, 0] }).taken).toBe(172); // ceil(171.43)
    });

    test('hit chance is Attack 270 against Defense 160 on the accuracy curve (0.668)', () => {
        const chance = Math.pow(280, 1.4) / (Math.pow(280, 1.4) + Math.pow(170, 1.4));
        expect(chance).toBeCloseTo(0.668, 3);
        expect(breath(true, { queue: [chance - 1e-6, 0.5] }).result.didHit).toBe(true);
        const miss = breath(true, { queue: [chance + 1e-6, 0.5] });
        expect(miss.result.didHit).toBe(false);
        expect(miss.taken).toBe(0);
    });

    test('a level bonus scales the ratio: level 11 is 4.4', () => {
        install({ rules: true });
        expect(new Ability('/abilities/dragonbreath', 11).abilityEffects[0].damageRatio).toBeCloseTo(4.4, 12);
    });

    test('flag off: the breath is the unknown style it was, skipped with a warning', () => {
        const { result, taken } = breath(false, { queue: [0, 0] });
        expect(result.didHit).toBe(false);
        expect(taken).toBe(0);
        expect(JSON.stringify(getSimWarnings())).toContain('dragonbreath');
    });

    test('Dragon Scale Coffee: drink concentration 0.2 makes it 360, read by the breath', () => {
        install({ rules: true });
        const player = readyTank({ coffee: true });
        const sim = simWith([player], [monster(DRAGON)]);
        player.combatDetails.combatStats.drinkConcentration = 0.2;
        sim.tryUseConsumable(player, player.drinks[0]);
        expect(CombatUtilities.dragonbreathResistance(player)).toBeCloseTo(360, 9);
        // Changes no resistance on the sheet (the wire shows the same)
        const or = CombatUtilities.overallResistance(player);
        player.updateCombatDetails();
        expect(CombatUtilities.overallResistance(player)).toBe(or);
    });

    test("Weaken (a bulwark's) cuts the dragon's other attacks but not its breath (measured live)", () => {
        install({ rules: true });
        const breathTaken = (weakenStacks) => {
            const dragon = monster(DRAGON);
            const target = readyTank();
            target.combatDetails.maxHitpoints = 1e9;
            target.combatDetails.currentHitpoints = 1e9;
            target.combatDetails.combatStats.weaken = 0.05;
            const sim = simWith([target], [dragon]);
            const fireball = new Ability('/abilities/fireball', 20);
            const smashBefore = dragon.combatDetails.smashMaxDamage;
            // The engine's own weaken path: each of the dragon's ability hits on the bulwark adds a stack
            for (let i = 0; i < weakenStacks; i++) {
                rolls.queue = [];
                sim.processAbilityDamageEffect(dragon, fireball, fireball.abilityEffects[0]);
            }
            const weakened = dragon.combatBuffs['/buff_uniques/weaken'];
            setTotals(target, 263);
            const hpBefore = target.combatDetails.currentHitpoints;
            rolls.queue = [0, 1 - 1e-12];
            const breath = new Ability('/abilities/dragonbreath', 1);
            CombatUtilities.processAttack(dragon, target, breath.abilityEffects[0]);
            return {
                taken: hpBefore - target.combatDetails.currentHitpoints,
                weakened,
                smashRatio: dragon.combatDetails.smashMaxDamage / smashBefore,
            };
        };
        const plain = breathTaken(0);
        const weakened = breathTaken(3);
        expect(weakened.weakened.ratioBoost).toBeLessThan(0);
        expect(weakened.smashRatio).toBeLessThan(1); // the auto attack is weakened
        expect(plain.taken).toBe(309);
        expect(weakened.taken).toBe(plain.taken); // the breath is not
    });
});

describe('Provoke expose', () => {
    function exposeAgainst(orValue, level) {
        install({ rules: true });
        const caster = readyTank();
        const attacker = monster(BRUTE);
        const sim = simWith([caster], [attacker]);
        const provoke = new Ability('/abilities/provoke', level);
        sim.processAbilityBuffEffect(caster, provoke, provoke.abilityEffects[0]);
        setTotals(caster, orValue);
        const armorBefore = attacker.combatDetails.totalArmor;
        const fireBefore = attacker.combatDetails.totalFireResistance;
        sim._applyExpose(attacker, caster);
        return { attacker, armorBefore, fireBefore, sim };
    }

    test('below the cap: 0.04 per 100 OR at level 1, armor and resistances x (1 - fraction)', () => {
        const { attacker, armorBefore, fireBefore } = exposeAgainst(200, 1);
        expect(attacker.combatDetails.totalArmor).toBeCloseTo(armorBefore * 0.92, 9);
        expect(attacker.combatDetails.totalFireResistance).toBeCloseTo(fireBefore * 0.92, 9);
        expect(attacker.combatBuffs['/buff_uniques/provoke_expose_on_attacker'].typeHrid).toBe(EXPOSED_BUFF_TYPE);
    });

    test('capped at 0.5 (the fit: level 200, OR 456.9 would be 0.546)', () => {
        const { attacker, armorBefore } = exposeAgainst(456.9, 200);
        expect(attacker.combatDetails.totalArmor).toBeCloseTo(armorBefore * 0.5, 9);
    });

    test('lasts 6 s', () => {
        const { attacker, armorBefore } = exposeAgainst(200, 1);
        attacker.removeExpiredBuffs(6 * ONE_SECOND - 1);
        expect(attacker.combatDetails.totalArmor).toBeCloseTo(armorBefore * 0.92, 9);
        attacker.removeExpiredBuffs(6 * ONE_SECOND);
        expect(attacker.combatDetails.totalArmor).toBeCloseTo(armorBefore, 9);
    });

    test("the caster's own expose buff changes nothing on the caster", () => {
        install({ rules: true });
        const caster = readyTank();
        const sim = simWith([caster], [monster(BRUTE)]);
        const armor = caster.combatDetails.totalArmor;
        const provoke = new Ability('/abilities/provoke', 200);
        sim.processAbilityBuffEffect(caster, provoke, provoke.abilityEffects[0]);
        expect(caster.combatDetails.totalArmor).toBe(armor);
    });

    describe('one expose per caster (developer, 2026-12-05: one instance per source, target and buff)', () => {
        const EXPOSE = '/buff_uniques/provoke_expose_on_attacker';

        /** Cast Provoke (level 200) on each caster; returns the expose ratio per 100 OR it gives them */
        function provoked(sim, ...casters) {
            for (const caster of casters) {
                const provoke = new Ability('/abilities/provoke', 200);
                sim.processAbilityBuffEffect(caster, provoke, provoke.abilityEffects[0]);
            }
            return casters[0].combatBuffs['/buff_uniques/provoke_expose'].ratioBoost;
        }

        test('a caster whose OR dropped replaces its own stronger expose at once', () => {
            install({ rules: true });
            const caster = readyTank();
            const attacker = monster(BRUTE);
            const sim = simWith([caster], [attacker]);
            const r = provoked(sim, caster);
            const armorBase = attacker.combatDetails.totalArmor;

            setTotals(caster, 400); // r x 400 / 100, under the 0.5 cap
            sim._processAttack(attacker, caster, null);
            expect(attacker.combatBuffs[EXPOSE].ratioBoost).toBeCloseTo(-4 * r, 9);

            sim.simulationTime = 2 * ONE_SECOND;
            setTotals(caster, 100); // Invincible ended
            sim._processAttack(attacker, caster, null);
            expect(attacker.combatBuffs[EXPOSE].ratioBoost).toBeCloseTo(-r, 9);
            expect(attacker.buffSources.get(EXPOSE)).toHaveLength(1);
            expect(attacker.combatDetails.totalArmor).toBeCloseTo(armorBase * (1 - r), 9);

            // The weaker one runs its own 6 s from the second hit
            attacker.removeExpiredBuffs(8 * ONE_SECOND - 1);
            expect(attacker.combatBuffs[EXPOSE].ratioBoost).toBeCloseTo(-r, 9);
            attacker.removeExpiredBuffs(8 * ONE_SECOND);
            expect(attacker.combatBuffs[EXPOSE]).toBeUndefined();
            expect(attacker.combatDetails.totalArmor).toBeCloseTo(armorBase, 9);
        });

        test('two casters: the strongest applies, and the weaker holds for its own time after it lapses', () => {
            install({ rules: true });
            const strong = readyTank({ hrid: 'strong' });
            const weak = readyTank({ hrid: 'weak' });
            const attacker = monster(BRUTE);
            const sim = simWith([strong, weak], [attacker]);
            const r = provoked(sim, strong, weak);
            const armorBase = attacker.combatDetails.totalArmor;
            setTotals(strong, 400);
            setTotals(weak, 100);

            sim._processAttack(attacker, strong, null); // 4r until 6 s
            sim.simulationTime = 1 * ONE_SECOND;
            sim._processAttack(attacker, weak, null); // r until 7 s
            expect(attacker.combatBuffs[EXPOSE].ratioBoost).toBeCloseTo(-4 * r, 9);
            expect(attacker.buffSources.get(EXPOSE)).toHaveLength(2);

            attacker.removeExpiredBuffs(6 * ONE_SECOND);
            expect(attacker.combatBuffs[EXPOSE].ratioBoost).toBeCloseTo(-r, 9);
            expect(attacker.combatDetails.totalArmor).toBeCloseTo(armorBase * (1 - r), 9);
            attacker.removeExpiredBuffs(7 * ONE_SECOND);
            expect(attacker.combatBuffs[EXPOSE]).toBeUndefined();
        });

        test('the same caster at the same OR refreshes its one expose', () => {
            install({ rules: true });
            const caster = readyTank();
            const attacker = monster(BRUTE);
            const sim = simWith([caster], [attacker]);
            const r = provoked(sim, caster);
            setTotals(caster, 200);
            sim._processAttack(attacker, caster, null);
            sim.simulationTime = 4 * ONE_SECOND;
            sim._processAttack(attacker, caster, null);
            expect(attacker.buffSources.get(EXPOSE)).toHaveLength(1);
            attacker.removeExpiredBuffs(10 * ONE_SECOND - 1);
            expect(attacker.combatBuffs[EXPOSE].ratioBoost).toBeCloseTo(-2 * r, 9);
        });
    });

    test('an auto attack on the caster exposes the attacker; flag off it does not', () => {
        for (const rules of [true, false]) {
            install({ rules });
            const caster = readyTank();
            const attacker = monster(BRUTE);
            const sim = simWith([caster], [attacker]);
            const provoke = new Ability('/abilities/provoke', 1);
            sim.processAbilityBuffEffect(caster, provoke, provoke.abilityEffects[0]);
            sim._processAttack(attacker, caster, null);
            expect(Boolean(attacker.combatBuffs['/buff_uniques/provoke_expose_on_attacker'])).toBe(rules);
        }
    });
});

describe('thorns and retaliation (stated, not measured)', () => {
    function exchange(rules) {
        install({ rules });
        const owner = readyTank();
        const attacker = monster(BRUTE);
        const spy = vi.spyOn(CombatUtilities, 'randomInt');
        // Every draw 0: the brute does not crit (rate 0), hits; the owner's thorns and retaliation crit
        const result = CombatUtilities.processAttack(attacker, owner, null);
        return { owner, attacker, spy, result };
    }

    test('crit on the owner, with its Amplify, crit damage, Shatter and Smite', () => {
        const { owner, attacker, spy, result } = exchange(true);
        const stats = owner.combatDetails.combatStats;
        const thornsMax =
            owner.combatDetails.defensiveMaxDamage * (1 + owner.combatDetails.totalArmor / 100) * stats.physicalThorns;
        const critMax = thornsMax * (1 + stats.physicalAmplify) * (1 + stats.criticalDamage);
        const [, thornCall, retaliationCall] = spy.mock.calls;
        expect(thornCall[0]).toBeCloseTo(critMax, 9);
        expect(thornCall[1]).toBeCloseTo(critMax, 9);

        const thornRoll = spy.mock.results[1].value;
        const armor = attacker.combatDetails.totalArmor / (1 + stats.armorPenetration + 0.1);
        const smite = 0.05 * Math.min(1, attacker.combatDetails.maxHitpoints / 10000);
        expect(result.thornDamageDone).toBe(Math.floor(Math.ceil((100 / (100 + armor)) * thornRoll) * (1 + smite)));

        const premitigated = Math.min(spy.mock.results[0].value, owner.combatDetails.defensiveMaxDamage * 5);
        const retaliationMax =
            stats.retaliation *
            (owner.combatDetails.defensiveMaxDamage + premitigated) *
            (1 + stats.physicalAmplify) *
            (1 + stats.criticalDamage);
        expect(retaliationCall[0]).toBeCloseTo(retaliationMax, 9);
        expect(retaliationCall[1]).toBeCloseTo(retaliationMax, 9);
    });

    test('a non-crit reflected roll scales both ends by Amplify', () => {
        const spy = vi.spyOn(CombatUtilities, 'randomInt').mockImplementation((a) => a);
        try {
            const roll = CombatUtilities.reflectRoll(100, 200, { crit: false, amplify: 0.5, critDamage: 0.5 });
            expect(spy).toHaveBeenCalledWith(150, 300);
            expect(roll).toBe(150);
        } finally {
            spy.mockRestore();
        }
    });

    test('flag off: no crit roll, no Amplify', () => {
        const { owner, spy } = exchange(false);
        const stats = owner.combatDetails.combatStats;
        const thornsMax =
            owner.combatDetails.defensiveMaxDamage * (1 + owner.combatDetails.totalArmor / 100) * stats.physicalThorns;
        expect(spy.mock.calls[1][0]).toBe(1);
        expect(spy.mock.calls[1][1]).toBeCloseTo(thornsMax, 9);
    });
});

describe('Smite', () => {
    function units() {
        const player = readyTank();
        const small = monster(BRUTE);
        small.combatDetails.maxHitpoints = 5000;
        small.isBoss = false;
        const big = monster(BRUTE);
        big.combatDetails.maxHitpoints = 25000;
        big.isBoss = false;
        return { player, small, big };
    }

    test('new rules: any enemy, scaled by max HP up to 10,000', () => {
        install({ rules: true });
        const { player, small, big } = units();
        expect(CombatUtilities.smiteValue(player, small, true)).toBeCloseTo(0.025, 12);
        expect(CombatUtilities.smiteValue(player, big, true)).toBeCloseTo(0.05, 12);
        expect(CombatUtilities.smiteValue(player, readyTank({ hrid: 'ally' }), true)).toBe(0);
        expect(CombatUtilities.smiteValue(small, player, true)).toBe(0);
    });

    test('old rules: bosses only, at full value', () => {
        install({ rules: false });
        const { player, small } = units();
        expect(CombatUtilities.smiteValue(player, small, false)).toBe(0);
        small.isBoss = true;
        expect(CombatUtilities.smiteValue(player, small, false)).toBe(0.05);
    });
});

describe('Dragon Planet bosses', () => {
    test('the Elder Dragon comes every 10th battle; every dragon is a boss through its own isBoss', () => {
        install({ rules: true, elder: true });
        const zone = new Zone(ZONE_HRID, 0);
        let tenth = null;
        for (let i = 1; i <= 10; i++) {
            const encounter = zone.getRandomEncounter();
            if (i < 10) {
                expect(encounter.length).toBeGreaterThan(0);
                expect(encounter.some((unit) => unit.hrid === ELDER)).toBe(false);
                expect(encounter.every((unit) => unit.isBoss)).toBe(true);
            } else tenth = encounter;
        }
        expect(tenth.map((unit) => unit.hrid)).toEqual([ELDER]);
        expect(tenth[0].isBoss).toBe(true);
        for (const hrid of [DRAGON, THORN, SKY]) expect(new Monster(hrid, 0).isBoss).toBe(true);
    });

    test('a monster whose detail has no isBoss is not a boss, rules on or off', () => {
        for (const rules of [true, false]) {
            const data = gameData({ rules, elder: true });
            delete data.combatMonsterDetailMap[DRAGON].isBoss;
            setGameData(data);
            expect(new Monster(DRAGON, 0).isBoss).toBe(false);
        }
    });
});
