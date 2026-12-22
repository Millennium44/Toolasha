/**
 * The 2026-12-22 test patch: Mayhem and Pierce weapons hit the last enemy harder with auto attacks, even when it is
 * the only one, and every parry heals the ally lowest by health fraction for 100. The amounts are fixed in the game's
 * client, not in its data.
 *
 * Damage is exact: every attacker always crits with no crit damage, so its roll has one value, and always lands
 * unless the test makes it miss.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';
import CombatSimulator from './combat-simulator.js';
import CombatUtilities from './combat-utilities.js';
import AutoAttackEvent from './events/auto-attack-event.js';
import { setGameData } from './game-data.js';
import { clearSimRng, seedSimRng } from './rng.js';

const STATS = {
    combatStyleHrid: '/combat_styles/smash',
    damageType: '/damage_types/physical',
    physicalAmplify: 0,
    armorPenetration: 0,
    physicalThorns: 0,
    elementalThorns: 0,
    criticalRate: 1,
    criticalDamage: 0,
    taskDamage: 0,
    damageTaken: 0,
    autoAttackDamage: 0,
    abilityDamage: 0,
    lifeSteal: 0,
    manaLeech: 0,
    retaliation: 0,
    threat: 100,
    parry: 0,
    mayhem: 0,
    pierce: 0,
    curse: 0,
    fury: 0,
    weaken: 0,
};

/** A unit with 1,000 max smash damage and 100 armor: a plain hit lands 500 */
function unit(hrid, isPlayer, { stats = {}, hp = 1e6, maxHp = 1e6, accuracy = 1e12 } = {}) {
    const self = {
        hrid,
        isPlayer,
        combatDetails: {
            currentHitpoints: hp,
            maxHitpoints: maxHp,
            smashAccuracyRating: accuracy,
            smashMaxDamage: 1000,
            smashEvasionRating: 1,
            totalArmor: 100,
            defensiveMaxDamage: 1,
            combatStats: { ...STATS, ...stats },
        },
        addHitpoints(amount) {
            const before = self.combatDetails.currentHitpoints;
            self.combatDetails.currentHitpoints = Math.min(before + amount, self.combatDetails.maxHitpoints);
            return self.combatDetails.currentHitpoints - before;
        },
        addManapoints: () => 0,
    };
    return self;
}

/**
 * One auto attack through the engine's own swing.
 * @returns {{hits: Object, gained: Array, timeline: Array}} Damage by target, the healing recorded, and the wipe log
 */
function swing(players, enemies, source, { rules = true, isDungeon = false } = {}) {
    setGameData({ dragonPlanetRules: rules });
    seedSimRng(20261222);
    const hits = {};
    const gained = [];
    const timeline = [];
    const sim = Object.assign(Object.create(CombatSimulator.prototype), {
        players,
        enemies,
        simulationTime: 1e9,
        zone: { isDungeon, encountersKilled: 1 },
        eventQueue: { clearEventsForUnit: () => {}, getByTypeAndSource: () => null, addEvent: () => {} },
        simResult: {
            addAttack: (from, to, ability, damage) => (hits[to.hrid] = damage),
            addHitpointsGained: (to, label, amount) => gained.push([to.hrid, label, amount]),
            addManapointsGained: () => {},
        },
    });
    sim.addToWipeLogs = (log) => timeline.push([log.ability, log.beforeHp, log.afterHp]);
    sim.addToWipeSupport = sim.addToWipeLogs;
    sim._finalizeDeath = () => {};
    sim._applyExpose = () => {};
    sim._applyFortify = () => {};
    sim.addNextAttackEvent = () => {};
    sim.checkEncounterEnd = () => {};
    sim.processAutoAttackEvent(new AutoAttackEvent(sim.simulationTime, source));
    return { hits, gained, timeline };
}

afterEach(() => {
    clearSimRng();
    setGameData(null);
    vi.restoreAllMocks();
});

const enemies = (count, options) => Array.from({ length: count }, (_, i) => unit(`m${i}`, false, options));

describe('Mayhem: 5% more auto attack damage on the last enemy', () => {
    const flail = (options) => unit('p', true, { ...options, stats: { mayhem: 1 } });

    test('the only enemy takes the bonus', () => {
        const player = flail();
        expect(swing([player], enemies(1), player).hits).toEqual({ m0: 525 });
    });

    test('the first of three does not', () => {
        const player = flail();
        expect(swing([player], enemies(3), player).hits).toEqual({ m0: 500 });
    });

    test('a chain of misses that reaches the last of three gives it the bonus', () => {
        const player = flail();
        const group = enemies(3);
        group[0].combatDetails.smashEvasionRating = 1e30;
        group[1].combatDetails.smashEvasionRating = 1e30;
        expect(swing([player], group, player).hits.m2).toBe(525);
    });

    test('dead enemies do not count', () => {
        const player = flail();
        const group = enemies(3);
        group[1].combatDetails.currentHitpoints = 0;
        group[2].combatDetails.currentHitpoints = 0;
        expect(swing([player], group, player).hits).toEqual({ m0: 525 });
    });

    test('a weapon without Mayhem or Pierce gets nothing, and neither does the live server', () => {
        const plain = unit('p', true);
        expect(swing([plain], enemies(1), plain).hits).toEqual({ m0: 500 });
        const player = flail();
        expect(swing([player], enemies(1), player, { rules: false }).hits).toEqual({ m0: 500 });
    });
});

describe('Pierce: 10% armor penetration on the last enemy', () => {
    const crossbow = (stats = {}) => unit('p', true, { stats: { pierce: 1, ...stats } });
    /** 1,000 into 100 armor at this penetration */
    const through = (penetration) => Math.ceil(1000 * (100 / (100 + 100 / (1 + penetration))));

    test('a chain pierces the first two plainly and the last with the bonus', () => {
        const player = crossbow();
        expect(swing([player], enemies(3), player).hits).toEqual({ m0: 500, m1: 500, m2: through(0.1) });
    });

    test('the only enemy takes it, added to penetration from elsewhere', () => {
        const player = crossbow({ armorPenetration: 0.3 });
        expect(swing([player], enemies(1), player).hits).toEqual({ m0: through(0.4) });
    });

    test('not on the live server', () => {
        const player = crossbow();
        expect(swing([player], enemies(1), player, { rules: false }).hits).toEqual({ m0: 500 });
    });
});

test('an ability never takes either bonus', () => {
    setGameData({ dragonPlanetRules: true });
    const strike = {
        combatStyleHrid: '/combat_styles/smash',
        damageType: '/damage_types/physical',
        damageFlat: 0,
        damageRatio: 1,
        bonusAccuracyRatio: 0,
        armorDamageRatio: 0,
    };
    const player = unit('p', true, { stats: { mayhem: 1, pierce: 1 } });
    const result = CombatUtilities.processAttack(player, enemies(1)[0], strike, undefined, { lastEnemy: true });
    expect(result.damageDone).toBe(500);
});

describe('Parry heals the ally lowest by health fraction for 100', () => {
    const party = (...specs) =>
        specs.map(([hp, maxHp, parry = 0], i) => unit(`p${i}`, true, { hp, maxHp, stats: { parry } }));

    test('the lowest fraction is healed, not the lowest hitpoints', () => {
        const players = party([900, 1000, 1], [400, 500], [1000, 2000]);
        const [monster] = enemies(1);
        expect(swing(players, [monster], monster).gained).toEqual([['p2', 'parry', 100]]);
        expect(players[2].combatDetails.currentHitpoints).toBe(1100);
    });

    test('solo, the parrier heals themselves, up to full', () => {
        const players = party([960, 1000, 1]);
        const [monster] = enemies(1);
        expect(swing(players, [monster], monster).gained).toEqual([['p0', 'parry', 40]]);
    });

    test('a dungeon wipe log lists the thorns of the counter before the heal, each at the HP it left', () => {
        const [parrier] = party([800, 1000, 1]);
        const monster = unit('m0', false, { stats: { physicalThorns: 1 } });
        const { timeline } = swing([parrier], [monster], monster, { isDungeon: true });
        const [thorns, heal] = timeline;
        expect(thorns[0]).toBe('physicalThorns');
        expect(thorns[1]).toBe(800);
        expect(heal).toEqual(['parry', thorns[2], thorns[2] + 100]);
        expect(parrier.combatDetails.currentHitpoints).toBe(heal[2]);
    });

    test('the dead are not healed, and a full party records nothing', () => {
        const [monster] = enemies(1);
        expect(swing(party([1000, 1000, 1], [0, 1000]), [monster], monster).gained).toEqual([]);
    });

    test('not on the live server', () => {
        const [monster] = enemies(1);
        expect(swing(party([500, 1000, 1]), [monster], monster, { rules: false }).gained).toEqual([]);
    });
});
