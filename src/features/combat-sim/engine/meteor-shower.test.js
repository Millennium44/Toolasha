/**
 * Meteor Shower (2026-12-13 test-server patch, Orion in Constellation Temple): the first charged ability that
 * hits the whole party. It takes the charged path Dragonbreath built (a 5 s charge, mana at the landing, a stun
 * or silence on the caster interrupting it), then lands as an ordinary ranged physical attack on every living
 * party member, each through its own armor. Driven through the simulator's own paths, five players of different
 * armor.
 */

import { describe, test, expect, afterEach } from 'vitest';

import Ability from './ability.js';
import CombatSimulator from './combat-simulator.js';
import AbilityCastEndEvent from './events/ability-cast-end-event.js';
import { setGameData } from './game-data.js';
import Monster from './monster.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import { getSimWarnings, resetSimWarnings } from './sim-warnings.js';
import Zone from './zone.js';
import { ONE_SECOND, ZONE_HRID, effect, gameData, tank } from './dragon-planet.fixture.js';

const METEOR = '/abilities/meteor_shower';
const ORION = '/monsters/orion';
const ARMOR = [0, 25, 100, 150, 300];
const NAMES = ['p0', 'p1', 'p2', 'p3', 'p4'];

/**
 * Game data with Meteor Shower and an Orion. The ability record is the test server's (initClientData,
 * 2026-12-13): isCharged, castDuration 5 s, cooldown 30 s, 100 mana, allEnemies, ranged physical, base damage
 * ratio 2 (+0.02 a level). Orion's levels and stats are this fixture's own; it always crits for exactly its
 * max (crit rate 1, crit damage 0), so every hit is a fixed number.
 */
function data(rules) {
    const base = gameData({ rules });
    base.abilityDetailMap[METEOR] = {
        hrid: METEOR,
        isSpecialAbility: false,
        isCharged: true,
        manaCost: 100,
        cooldownDuration: 30 * ONE_SECOND,
        castDuration: 5 * ONE_SECOND,
        defaultCombatTriggers: [],
        abilityEffects: [
            effect({
                targetType: 'allEnemies',
                combatStyleHrid: '/combat_styles/ranged',
                damageType: '/damage_types/physical',
                baseDamageRatio: 2,
                baseDamageRatioLevelBonus: 0.02,
            }),
        ],
    };
    base.combatMonsterDetailMap[ORION] = {
        experience: 100,
        enrageTime: 600 * ONE_SECOND,
        isBoss: true,
        // "meteor_shower@1" in the memory: read here as ability level 1 (live check)
        abilities: [{ abilityHrid: METEOR, level: 1, minDifficultyTier: 0 }],
        combatDetails: {
            staminaLevel: 400,
            intelligenceLevel: 150,
            attackLevel: 200,
            meleeLevel: 1,
            defenseLevel: 100,
            rangedLevel: 190,
            magicLevel: 1,
            attackInterval: 3 * ONE_SECOND,
            combatStats: {
                combatStyleHrids: ['/combat_styles/ranged'],
                damageType: '/damage_types/physical',
                attackInterval: 0,
                criticalRate: 1,
                criticalDamage: 0,
            },
        },
    };
    base.combatStyleDetailMap['/combat_styles/ranged'] = { skillExpMap: { '/skills/ranged': 1 } };
    return base;
}

const armorBuff = (flatBoost) => ({
    uniqueHrid: '/buff_uniques/test_armor',
    typeHrid: '/buff_types/armor',
    ratioBoost: 0,
    ratioBoostLevelBonus: 0,
    flatBoost,
    flatBoostLevelBonus: 0,
    duration: 0,
});

function setup({ rules = true } = {}) {
    setGameData(data(rules));
    seedSimRng(13);
    resetSimWarnings();
    const zone = new Zone(ZONE_HRID, 0);
    const players = NAMES.map((hrid, i) => {
        const player = tank(Player, { hrid });
        // No thorns, retaliation or crit: only the armor differs between them
        player.extraBuffs = [armorBuff(ARMOR[i])];
        player.zoneBuffs = zone.buffs;
        player.generatePermanentBuffs();
        player.reset(0);
        for (const ability of player.abilities) if (ability) ability.lastUsed = Number.MAX_SAFE_INTEGER / 2;
        return player;
    });
    const sim = new CombatSimulator(players, zone);
    sim.simulationTime = 0;
    const orion = new Monster(ORION, 0);
    orion.reset(0);
    orion.abilities[0].lastUsed = Number.MIN_SAFE_INTEGER;
    // Every meteor lands: what is under test is the charge and the per-target armor, not the hit roll
    orion.combatDetails.rangedAccuracyRating = 1e12;
    sim.enemies = [orion];
    return { sim, players, orion };
}

function castEvent(sim, unit) {
    return sim.eventQueue.getByTypeAndSource(AbilityCastEndEvent.type, unit);
}

function runUntil(sim, { event = null, time = Infinity }) {
    for (;;) {
        const next = sim.eventQueue.minHeap.data.length > 0 ? sim.eventQueue.getNextEvent() : null;
        if (!next) return;
        if (next.time > time) {
            sim.eventQueue.addEvent(next);
            sim.simulationTime = time;
            return;
        }
        sim.processEvent(next);
        if (next === event) return;
    }
}

/** `{playerHrid: {damage: count}}` for the meteors Orion has landed */
function meteorHits(sim) {
    const out = {};
    for (const [target, abilities] of Object.entries(sim.simResult.attacks[ORION] || {})) {
        if (abilities[METEOR]) out[target] = abilities[METEOR];
    }
    return out;
}

function control(sim, from, target, hrid) {
    const ability = new Ability(hrid, 1);
    target.combatDetails.smashEvasionRating = 1e-9;
    target.combatDetails.rangedEvasionRating = 1e-9;
    sim.processAbilityDamageEffect(from, ability, ability.abilityEffects[0]);
}

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('a Meteor Shower that lands', () => {
    test('one charge, 100 mana at the landing, then every member hit once through its own armor', () => {
        const { sim, players, orion } = setup();
        orion.combatDetails.combatStats.castSpeed = 0;
        const mana = orion.combatDetails.currentManapoints;
        sim.addNextAttackEvent(orion);
        const event = castEvent(sim, orion);
        expect(event.charged).toBe(true);
        expect(event.time).toBe(5 * ONE_SECOND);
        expect(orion.isCharging()).toBe(true);
        expect(orion.combatDetails.currentManapoints).toBe(mana);

        const before = players.map((player) => player.combatDetails.currentHitpoints);
        runUntil(sim, { event });

        expect(orion.isCharging()).toBe(false);
        expect(orion.combatDetails.currentManapoints).toBe(mana - 100);
        expect(orion.abilities[0].lastUsed).toBe(0);

        // Level 1: ratio 2. A crit for exactly the max, then 100 / (100 + armor), rounded up
        const max = 2 * orion.combatDetails.rangedMaxDamage;
        expect(Number.isInteger(max)).toBe(true);
        const hits = meteorHits(sim);
        expect(Object.keys(hits).sort()).toEqual(NAMES);
        players.forEach((player, i) => {
            const armor = player.combatDetails.totalArmor;
            const expected = Math.ceil((100 / (100 + armor)) * max);
            expect(hits[player.hrid], player.hrid).toEqual({ [expected]: 1 });
            expect(before[i] - player.combatDetails.currentHitpoints).toBe(expected);
        });
        // More armor, less damage, strictly
        const taken = players.map((player, i) => before[i] - player.combatDetails.currentHitpoints);
        for (let i = 1; i < taken.length; i++) expect(taken[i]).toBeLessThan(taken[i - 1]);
        expect(getSimWarnings()).toEqual([]);
    });

    test('a member already down is skipped; the other four are hit', () => {
        const { sim, players, orion } = setup();
        sim.addNextAttackEvent(orion);
        const event = castEvent(sim, orion);
        players[2].combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(players[2]);
        runUntil(sim, { event });
        expect(Object.keys(meteorHits(sim)).sort()).toEqual(['p0', 'p1', 'p3', 'p4']);
    });

    test('rules off: no charge state, the cast still lands on all five', () => {
        const { sim, orion } = setup({ rules: false });
        sim.addNextAttackEvent(orion);
        const event = castEvent(sim, orion);
        expect(event.charged).toBeUndefined();
        expect(orion.isCharging()).toBe(false);
        runUntil(sim, { event });
        expect(Object.keys(meteorHits(sim)).sort()).toEqual(NAMES);
    });
});

describe('a Meteor Shower interrupted', () => {
    test('a stun at 4.9 s: no member is hit, no mana is spent, the cooldown runs from the charge start', () => {
        const { sim, players, orion } = setup();
        orion.combatDetails.combatStats.castSpeed = 0;
        const mana = orion.combatDetails.currentManapoints;
        sim.addNextAttackEvent(orion);
        runUntil(sim, { time: 4.9 * ONE_SECOND });
        expect(orion.isCharging()).toBe(true);
        control(sim, players[0], orion, '/abilities/stunning_blow');
        expect(orion.isStunned).toBe(true);
        expect(orion.isCharging()).toBe(false);
        expect(castEvent(sim, orion)).toBeNull();
        runUntil(sim, { time: 10 * ONE_SECOND });
        expect(meteorHits(sim)).toEqual({});
        expect(orion.combatDetails.currentManapoints).toBe(mana);
        expect(orion.abilities[0].lastUsed).toBe(0);
    });

    test('a silence interrupts it too', () => {
        const { sim, players, orion } = setup();
        const mana = orion.combatDetails.currentManapoints;
        sim.addNextAttackEvent(orion);
        runUntil(sim, { time: 2 * ONE_SECOND });
        control(sim, players[1], orion, '/abilities/silencing_shot');
        expect(orion.isSilenced).toBe(true);
        expect(orion.isCharging()).toBe(false);
        runUntil(sim, { time: 6 * ONE_SECOND });
        expect(meteorHits(sim)).toEqual({});
        expect(orion.combatDetails.currentManapoints).toBe(mana);
    });
});
