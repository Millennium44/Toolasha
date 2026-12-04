/**
 * Dragonbreath's charge (2026-12-04 test-server patch): the breath and its mana when the charge ends, and
 * a stun or silence on the caster in between interrupting it. Every way a charge can end is driven here through
 * the simulator's own paths: it lands, the caster is stunned (at 4.9 s) or silenced, the caster dies, the
 * target dies, the wave ends, the queue is cleared. Plus the "Charging Status" trigger, two dragons charging at
 * once, and whole seeded runs with the rules on (test-server and pre-patch data) that must finish cleanly.
 */

import { describe, test, expect, afterEach } from 'vitest';

import Ability from './ability.js';
import CombatSimulator from './combat-simulator.js';
import AbilityCastEndEvent from './events/ability-cast-end-event.js';
import AutoAttackEvent from './events/auto-attack-event.js';
import { setGameData } from './game-data.js';
import Monster from './monster.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import { getSimWarnings, resetSimWarnings } from './sim-warnings.js';
import Trigger from './trigger.js';
import Zone from './zone.js';
import { DRAGON, ONE_SECOND, ZONE_HRID, digest, gameData, tank } from './dragon-planet.fixture.js';

const BREATH = '/abilities/dragonbreath';

/**
 * A party of two tanks against `count` dragons, the breath ready on each, nothing else ready.
 * @param {number} count - Dragons
 * @param {boolean} [rules] - dragonPlanetRules
 */
function setup(count = 1, rules = true) {
    setGameData(gameData({ rules }));
    seedSimRng(11);
    resetSimWarnings();
    const zone = new Zone(ZONE_HRID, 0);
    const players = [tank(Player, { hrid: 'tank' }), tank(Player, { hrid: 'second' })];
    for (const player of players) {
        player.zoneBuffs = zone.buffs;
        player.generatePermanentBuffs();
        player.reset(0);
        // Keep the tanks from casting: only what a test does happens
        for (const ability of player.abilities) if (ability) ability.lastUsed = Number.MAX_SAFE_INTEGER / 2;
    }
    const sim = new CombatSimulator(players, zone);
    sim.simulationTime = 0;
    const dragons = [];
    for (let i = 0; i < count; i++) {
        const dragon = new Monster(DRAGON, 0);
        dragon.reset(0);
        for (const ability of dragon.abilities) {
            if (ability) ability.lastUsed = ability.hrid === BREATH ? Number.MIN_SAFE_INTEGER : 0;
        }
        dragons.push(dragon);
    }
    sim.enemies = dragons;
    return { sim, players, dragons };
}

function castEvent(sim, unit) {
    return sim.eventQueue.getByTypeAndSource(AbilityCastEndEvent.type, unit);
}

/** Pop and process events, in order, up to and including `until` (or until the time passes `time`) */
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

/** A stun or silence landing on `target` at the current time, through the ability path that applies it */
function control(sim, from, target, hrid) {
    const ability = new Ability(hrid, 1);
    target.combatDetails.smashEvasionRating = 1e-9; // the controlling blow cannot miss
    sim.enemies = [target, ...sim.enemies.filter((unit) => unit !== target)];
    sim.processAbilityDamageEffect(from, ability, ability.abilityEffects[0]);
}

function breathAttacks(sim, dragon) {
    const onTargets = sim.simResult.attacks[dragon.hrid] || {};
    return Object.values(onTargets).reduce((sum, abilities) => {
        const hits = abilities[BREATH] || {};
        return sum + Object.values(hits).reduce((a, b) => a + b, 0);
    }, 0);
}

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('a charge that lands', () => {
    test('no mana at the start; lands 5 s / (1 + cast speed) later (4.405 s at Attack 270) and pays 100', () => {
        const { sim, dragons } = setup();
        const [dragon] = dragons;
        const mana = dragon.combatDetails.currentManapoints;
        sim.addNextAttackEvent(dragon);
        const event = castEvent(sim, dragon);
        // The wire's `int` for Frostfire's breath was 4405286343 ns
        expect(event.time).toBeCloseTo(4405286343, -1);
        // Measured live: no mana drop at any charge start, -100 at every landing (369/369)
        expect(dragon.combatDetails.currentManapoints).toBe(mana);
        expect(dragon.isCharging()).toBe(true);

        runUntil(sim, { event });
        expect(dragon.isCharging()).toBe(false);
        expect(dragon.combatDetails.currentManapoints).toBe(mana - 100);
        expect(dragon.abilities[0].lastUsed).toBe(0); // the cooldown runs from the charge's start (measured)
        expect(breathAttacks(sim, dragon)).toBe(1);
        // The tanks carry retaliation, but nothing answers a breath: no retaliation row, not even a miss
        const struck = sim.simResult.attacks.tank?.[DRAGON] || sim.simResult.attacks.second?.[DRAGON] || {};
        expect(struck.retaliation).toBeUndefined();
    });

    test('flag off: no charge, mana at the end, the old cast', () => {
        const { sim, dragons } = setup(1, false);
        const [dragon] = dragons;
        const mana = dragon.combatDetails.currentManapoints;
        sim.addNextAttackEvent(dragon);
        expect(dragon.combatDetails.currentManapoints).toBe(mana);
        expect(dragon.isCharging()).toBe(false);
        expect(castEvent(sim, dragon).charged).toBeUndefined();
    });

    test('a caster left short of the cost by landing still breathes, spending what it has (unmeasured)', () => {
        const { sim, dragons } = setup();
        const [dragon] = dragons;
        sim.addNextAttackEvent(dragon);
        const event = castEvent(sim, dragon);
        dragon.combatDetails.currentManapoints = 40;
        runUntil(sim, { event });
        expect(dragon.combatDetails.currentManapoints).toBe(0);
        expect(breathAttacks(sim, dragon)).toBe(1);
    });
});

describe('a charge interrupted', () => {
    test('a stun at 4.9 s, before the 5 s charge lands (cast speed 0): the breath is lost, its cooldown runs on', () => {
        const { sim, dragons, players } = setup();
        const [dragon] = dragons;
        dragon.combatDetails.combatStats.castSpeed = 0;
        const mana = dragon.combatDetails.currentManapoints;
        sim.addNextAttackEvent(dragon);
        expect(castEvent(sim, dragon).time).toBe(5 * ONE_SECOND);

        runUntil(sim, { time: 4.9 * ONE_SECOND });
        expect(dragon.isCharging()).toBe(true);
        control(sim, players[0], dragon, '/abilities/stunning_blow');
        expect(dragon.isStunned).toBe(true);
        expect(dragon.isCharging()).toBe(false);
        expect(castEvent(sim, dragon)).toBeNull();
        // Measured live: 0 of 62 interrupted breaths spent mana
        expect(dragon.combatDetails.currentManapoints).toBe(mana);
        // Measured (a sim author, 396 breaths): the cooldown started with the charge and is not given back
        expect(dragon.abilities[0].lastUsed).toBe(0);
        runUntil(sim, { time: 7 * ONE_SECOND });
        expect(breathAttacks(sim, dragon)).toBe(0);
        // No re-charge once the stun ends: the next charge waits out the 20 s from the interrupted one's start
        runUntil(sim, { time: 20 * ONE_SECOND - 1 });
        expect(dragon.isCharging()).toBe(false);
        expect(dragon.abilities[0].lastUsed).toBe(0);
        runUntil(sim, { time: 30 * ONE_SECOND });
        expect(dragon.abilities[0].lastUsed).toBeGreaterThanOrEqual(20 * ONE_SECOND);
    });

    test('a silence interrupts it too, and the caster goes back to attacking', () => {
        const { sim, dragons, players } = setup();
        const [dragon] = dragons;
        const mana = dragon.combatDetails.currentManapoints;
        sim.addNextAttackEvent(dragon);
        runUntil(sim, { time: 2 * ONE_SECOND });
        control(sim, players[0], dragon, '/abilities/silencing_shot');
        expect(dragon.isSilenced).toBe(true);
        expect(dragon.isCharging()).toBe(false);
        expect(dragon.combatDetails.currentManapoints).toBe(mana);
        expect(sim.eventQueue.getByTypeAndSource(AutoAttackEvent.type, dragon)).not.toBeNull();
        runUntil(sim, { time: 6 * ONE_SECOND });
        expect(breathAttacks(sim, dragon)).toBe(0);
    });

    test('two dragons charging at once: stunning one leaves the other to land', () => {
        const { sim, dragons, players } = setup(2);
        const [first, second] = dragons;
        sim.addNextAttackEvent(first);
        sim.addNextAttackEvent(second);
        expect(first.isCharging() && second.isCharging()).toBe(true);
        const secondCast = castEvent(sim, second);
        control(sim, players[0], first, '/abilities/stunning_blow');
        expect(first.isCharging()).toBe(false);
        expect(second.isCharging()).toBe(true);
        runUntil(sim, { event: secondCast });
        // Both are Frostfire Dragons, so the result counts their breaths together: one landed
        expect(breathAttacks(sim, second)).toBe(1);
    });
});

describe('a charge cut short by the fight', () => {
    test('the caster dies mid-charge: its cast goes with it', () => {
        const { sim, dragons } = setup();
        const [dragon] = dragons;
        sim.addNextAttackEvent(dragon);
        // What a death does to the queue (CombatSimulator: clearEventsForUnit, then the death bookkeeping)
        dragon.combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(dragon);
        expect(dragon.isCharging()).toBe(false);
        expect(castEvent(sim, dragon)).toBeNull();
    });

    test('the target dies mid-charge: the breath lands on someone still standing', () => {
        const { sim, dragons, players } = setup();
        const [dragon] = dragons;
        sim.addNextAttackEvent(dragon);
        const event = castEvent(sim, dragon);
        players[0].combatDetails.currentHitpoints = 0;
        sim.eventQueue.clearEventsForUnit(players[0]);
        runUntil(sim, { event });
        expect(sim.simResult.attacks[DRAGON].second[BREATH]).toBeDefined();
        expect(sim.simResult.attacks[DRAGON].tank?.[BREATH]).toBeUndefined();
    });

    test('a new wave or a cleared queue ends the charge state', () => {
        const { sim, dragons } = setup();
        const [dragon] = dragons;
        sim.addNextAttackEvent(dragon);
        sim.eventQueue.clearEventsOfType(AbilityCastEndEvent.type);
        expect(dragon.isCharging()).toBe(false);

        const again = setup();
        again.sim.addNextAttackEvent(again.dragons[0]);
        again.sim.eventQueue.clear();
        expect(again.dragons[0].isCharging()).toBe(false);
    });
});

describe('the Charging Status trigger', () => {
    test('reads true on a charging target, false before and after', () => {
        const { sim, dragons, players } = setup();
        const [dragon] = dragons;
        const trigger = new Trigger(
            '/combat_trigger_dependencies/targeted_enemy',
            '/combat_trigger_conditions/charging_status',
            '/combat_trigger_comparators/is_active'
        );
        const read = () => trigger.isActive(players[0], dragon, sim.players, sim.enemies, sim.simulationTime);
        expect(read()).toBe(false);
        sim.addNextAttackEvent(dragon);
        const event = castEvent(sim, dragon);
        expect(read()).toBe(true);
        runUntil(sim, { event });
        expect(read()).toBe(false);
        expect(getSimWarnings()).toEqual([]);
    });

    test("a player's stun on that trigger waits for the charge, then interrupts it", () => {
        const { sim, dragons, players } = setup();
        const [dragon] = dragons;
        const [player] = players;
        const trigger = new Trigger(
            '/combat_trigger_dependencies/targeted_enemy',
            '/combat_trigger_conditions/charging_status',
            '/combat_trigger_comparators/is_active'
        );
        const stun = new Ability('/abilities/stunning_blow', 1, [trigger]);
        player.abilities[2] = stun;
        dragon.combatDetails.smashEvasionRating = 1e-9; // the stun cannot miss

        // Nothing charging: the trigger holds the stun back and the player swings instead
        sim.addNextAttackEvent(player);
        expect(castEvent(sim, player)).toBeNull();
        sim.eventQueue.clearEventsForUnit(player);

        sim.addNextAttackEvent(dragon);
        sim.addNextAttackEvent(player);
        const stunCast = castEvent(sim, player);
        expect(stunCast.ability).toBe(stun);
        runUntil(sim, { event: stunCast });
        expect(dragon.isStunned).toBe(true);
        expect(dragon.isCharging()).toBe(false);
        runUntil(sim, { time: 6 * ONE_SECOND });
        expect(breathAttacks(sim, dragon)).toBe(0);
    });
});

describe('whole runs with the rules on', () => {
    function hour(seed, options, coffee = false) {
        setGameData(gameData(options));
        seedSimRng(seed);
        resetSimWarnings();
        const zone = new Zone(ZONE_HRID, 0);
        const players = [tank(Player, { hrid: 'tank', coffee }), tank(Player, { hrid: 'second', coffee })];
        for (const player of players) player.zoneBuffs = zone.buffs;
        return new CombatSimulator(players, zone).simulate(3600 * ONE_SECOND);
    }

    test('test-server data: breaths land, the coffee is drunk, nothing is unknown or NaN', () => {
        const result = hour(3, { rules: true }, true);
        expect(result.encounters).toBeGreaterThan(10);
        const breaths = Object.values(result.attacks[DRAGON] || {}).filter((abilities) => abilities[BREATH]);
        expect(breaths.length).toBeGreaterThan(0);
        expect(result.consumablesUsed.tank?.['/items/dragon_scale_coffee']).toBeGreaterThan(0);
        expect(digest(result)).not.toContain('NaN');
        expect(getSimWarnings()).toEqual([]);
    });

    test('pre-patch data with the rules on (an old copy of the client data): it runs', () => {
        const result = hour(4, { live: true, rules: true });
        expect(result.encounters).toBeGreaterThan(10);
        expect(digest(result)).not.toContain('NaN');
    });

    test('the coffee lowers what the breath does', () => {
        const total = (result) =>
            Object.values(result.attacks[DRAGON] || {}).reduce(
                (sum, abilities) =>
                    sum +
                    Object.entries(abilities[BREATH] || {}).reduce(
                        (s, [hit, count]) => (hit === 'miss' ? s : s + Number(hit) * count),
                        0
                    ),
                0
            ) /
            Object.values(result.attacks[DRAGON] || {}).reduce(
                (sum, abilities) =>
                    sum +
                    Object.entries(abilities[BREATH] || {}).reduce(
                        (s, [hit, count]) => (hit === 'miss' ? s : s + count),
                        0
                    ),
                0
            );
        expect(total(hour(5, { rules: true }, true))).toBeLessThan(total(hour(5, { rules: true }, false)));
    });
});
