// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
/**
 * Tests for CombatUnit buff-source stacking
 * Game rule: the strongest source of a buff applies; when it expires the
 * next strongest still-active source takes over.
 */

import { describe, test, expect } from 'vitest';
import CombatUnit from './combat-unit.js';
import Player from './player.js';

function makeUnit() {
    const unit = new CombatUnit();
    // Buff bookkeeping is what's under test; stat recalculation needs game data
    unit.updateCombatDetails = () => {};
    return unit;
}

function auraBuff(ratioBoost, duration) {
    return {
        uniqueHrid: '/buff_uniques/speed_aura',
        typeHrid: '/buff_types/attack_speed',
        ratioBoost,
        ratioBoostLevelBonus: 0,
        flatBoost: 0,
        flatBoostLevelBonus: 0,
        duration,
    };
}

const NS = 1e9;

describe('CombatUnit.addBuff strongest-source selection', () => {
    test('stronger source applies regardless of cast order', () => {
        const unit = makeUnit();

        unit.addBuff(auraBuff(0.2, 60 * NS), 0);
        unit.addBuff(auraBuff(0.1, 60 * NS), 1 * NS);
        expect(unit.combatBuffs['/buff_uniques/speed_aura'].ratioBoost).toBe(0.2);

        const unit2 = makeUnit();
        unit2.addBuff(auraBuff(0.1, 60 * NS), 0);
        unit2.addBuff(auraBuff(0.2, 60 * NS), 1 * NS);
        expect(unit2.combatBuffs['/buff_uniques/speed_aura'].ratioBoost).toBe(0.2);
    });

    test('does not mutate the shared buff definition', () => {
        const unit = makeUnit();
        const definition = auraBuff(0.2, 60 * NS);

        unit.addBuff(definition, 5 * NS);

        expect(definition.startTime).toBeUndefined();
    });

    test('same-strength reapplication refreshes instead of stacking sources', () => {
        const unit = makeUnit();

        unit.addBuff(auraBuff(0.2, 60 * NS), 0);
        unit.addBuff(auraBuff(0.2, 60 * NS), 30 * NS);

        expect(unit.buffSources.get('/buff_uniques/speed_aura')).toHaveLength(1);
        // Refreshed: expires at 90s, not 60s
        unit.removeExpiredBuffs(70 * NS);
        expect(unit.combatBuffs['/buff_uniques/speed_aura']).toBeDefined();
    });

    test('debuffs compare by magnitude (more negative wins)', () => {
        const unit = makeUnit();
        const curse = (flatBoost) => ({
            uniqueHrid: '/buff_uniques/curse',
            typeHrid: '/buff_types/damage',
            ratioBoost: 0,
            ratioBoostLevelBonus: 0,
            flatBoost,
            flatBoostLevelBonus: 0,
            duration: 60 * NS,
        });

        unit.addBuff(curse(-50), 0);
        unit.addBuff(curse(-20), 1 * NS);

        expect(unit.combatBuffs['/buff_uniques/curse'].flatBoost).toBe(-50);
    });
});

describe('CombatUnit.removeExpiredBuffs fallback', () => {
    test('falls back to the next strongest source when the strongest expires', () => {
        const unit = makeUnit();

        // Strong aura for 30s, weak aura for 120s
        unit.addBuff(auraBuff(0.3, 30 * NS), 0);
        unit.addBuff(auraBuff(0.1, 120 * NS), 0);
        expect(unit.combatBuffs['/buff_uniques/speed_aura'].ratioBoost).toBe(0.3);

        unit.removeExpiredBuffs(31 * NS);
        expect(unit.combatBuffs['/buff_uniques/speed_aura'].ratioBoost).toBe(0.1);
        expect(unit.buffSources.get('/buff_uniques/speed_aura')).toHaveLength(1);
    });

    test('removes the buff entirely when all sources expire', () => {
        const unit = makeUnit();

        unit.addBuff(auraBuff(0.3, 30 * NS), 0);
        unit.addBuff(auraBuff(0.1, 60 * NS), 0);

        unit.removeExpiredBuffs(61 * NS);
        expect(unit.combatBuffs['/buff_uniques/speed_aura']).toBeUndefined();
        expect(unit.buffSources.has('/buff_uniques/speed_aura')).toBe(false);
    });

    test('directly-written buffs without source lists still expire', () => {
        const unit = makeUnit();
        unit.combatBuffs['/buff_uniques/fury_damage'] = {
            uniqueHrid: '/buff_uniques/fury_damage',
            typeHrid: '/buff_types/damage',
            ratioBoost: 0.5,
            flatBoost: 0,
            startTime: 0,
            duration: 10 * NS,
        };

        unit.removeExpiredBuffs(11 * NS);
        expect(unit.combatBuffs['/buff_uniques/fury_damage']).toBeUndefined();
    });

    test('clearBuffs resets buff sources', () => {
        const unit = makeUnit();
        unit.addBuff(auraBuff(0.3, 30 * NS), 0);

        unit.clearBuffs();
        expect(unit.buffSources.size).toBe(0);
        expect(unit.combatBuffs['/buff_uniques/speed_aura']).toBeUndefined();
    });
});

// Developer, 2026-12-05, for every buff and debuff: one instance per (applying unit, target, buff unique). A unit's
// new application replaces its own, even a weaker one; different units' instances coexist and the strongest applies.
describe('CombatUnit.addBuff keeps one instance per applier', () => {
    const HRID = '/buff_uniques/speed_aura';
    const ratio = (unit) => unit.combatBuffs[HRID]?.ratioBoost;
    const count = (unit) => unit.buffSources.get(HRID)?.length ?? 0;

    test('a weaker reapply from the same applier replaces its stronger one at once', () => {
        const unit = makeUnit();
        const a = makeUnit();
        unit.addBuff(auraBuff(0.3, 60 * NS), 0, a);
        unit.addBuff(auraBuff(0.1, 60 * NS), 5 * NS, a);
        expect(ratio(unit)).toBe(0.1);
        expect(count(unit)).toBe(1);
        unit.removeExpiredBuffs(65 * NS - 1);
        expect(ratio(unit)).toBe(0.1);
        unit.removeExpiredBuffs(65 * NS);
        expect(ratio(unit)).toBeUndefined();
    });

    test('a stronger reapply from the same applier replaces its weaker one', () => {
        const unit = makeUnit();
        const a = makeUnit();
        unit.addBuff(auraBuff(0.1, 120 * NS), 0, a);
        unit.addBuff(auraBuff(0.3, 30 * NS), 5 * NS, a);
        expect(ratio(unit)).toBe(0.3);
        expect(count(unit)).toBe(1);
        // The weaker one is gone, not waiting underneath
        unit.removeExpiredBuffs(35 * NS);
        expect(ratio(unit)).toBeUndefined();
    });

    test('the same applier at the same strength refreshes', () => {
        const unit = makeUnit();
        const a = makeUnit();
        unit.addBuff(auraBuff(0.2, 60 * NS), 0, a);
        unit.addBuff(auraBuff(0.2, 60 * NS), 30 * NS, a);
        expect(count(unit)).toBe(1);
        unit.removeExpiredBuffs(89 * NS);
        expect(ratio(unit)).toBe(0.2);
        unit.removeExpiredBuffs(90 * NS);
        expect(ratio(unit)).toBeUndefined();
    });

    test('two appliers: the strongest applies, and the weaker holds for its own time after it lapses', () => {
        const unit = makeUnit();
        const a = makeUnit();
        const b = makeUnit();
        unit.addBuff(auraBuff(0.3, 30 * NS), 0, a);
        unit.addBuff(auraBuff(0.1, 30 * NS), 10 * NS, b);
        expect(ratio(unit)).toBe(0.3);
        expect(count(unit)).toBe(2);
        unit.removeExpiredBuffs(30 * NS);
        expect(ratio(unit)).toBe(0.1);
        unit.removeExpiredBuffs(40 * NS);
        expect(ratio(unit)).toBeUndefined();
    });

    test("three appliers: one's weaker reapply replaces only its own", () => {
        const unit = makeUnit();
        const [a, b, c] = [makeUnit(), makeUnit(), makeUnit()];
        unit.addBuff(auraBuff(0.3, 60 * NS), 0, a);
        unit.addBuff(auraBuff(0.2, 60 * NS), 0, b);
        unit.addBuff(auraBuff(0.1, 60 * NS), 0, c);
        expect(ratio(unit)).toBe(0.3);
        unit.addBuff(auraBuff(0.05, 60 * NS), 5 * NS, a);
        expect(ratio(unit)).toBe(0.2);
        expect(count(unit)).toBe(3);
        unit.addBuff(auraBuff(0.25, 60 * NS), 6 * NS, c);
        expect(ratio(unit)).toBe(0.25);
        expect(count(unit)).toBe(3);
    });

    test('two appliers at the same strength count once, and the effective one is the latest to expire', () => {
        const unit = makeUnit();
        const a = makeUnit();
        const b = makeUnit();
        unit.addBuff(auraBuff(0.2, 60 * NS), 0, a);
        unit.addBuff(auraBuff(0.2, 60 * NS), 20 * NS, b);
        expect(Object.keys(unit.combatBuffs)).toEqual([HRID]);
        expect(unit.combatBuffs[HRID].startTime).toBe(20 * NS);
        unit.removeExpiredBuffs(60 * NS);
        expect(ratio(unit)).toBe(0.2);
        unit.removeExpiredBuffs(80 * NS);
        expect(ratio(unit)).toBeUndefined();
    });

    test('no applier keeps the old rule: same strength refreshes, a weaker one waits underneath', () => {
        const unit = makeUnit();
        unit.addBuff(auraBuff(0.3, 30 * NS), 0);
        unit.addBuff(auraBuff(0.1, 60 * NS), 5 * NS);
        expect(ratio(unit)).toBe(0.3);
        expect(count(unit)).toBe(2);
        unit.addBuff(auraBuff(0.3, 30 * NS), 10 * NS);
        expect(count(unit)).toBe(2);
        unit.removeExpiredBuffs(40 * NS);
        expect(ratio(unit)).toBe(0.1);
        // An applier's instance never replaces a sourceless one
        unit.addBuff(auraBuff(0.05, 60 * NS), 41 * NS, makeUnit());
        expect(count(unit)).toBe(2);
        expect(ratio(unit)).toBe(0.1);
    });

    test('the applier is not serialized with the buff', () => {
        const unit = makeUnit();
        unit.addBuff(auraBuff(0.2, 60 * NS), 0, makeUnit());
        expect(Object.keys(unit.combatBuffs[HRID])).not.toContain('applier');
        expect(() => JSON.stringify(unit.combatBuffs)).not.toThrow();
        expect(structuredClone(unit.combatBuffs)[HRID].ratioBoost).toBe(0.2);
    });
});

describe('CombatUnit.updateCombatDetails max HP/MP buffs', () => {
    // The guild shrine's max-HP/MP bonus arrives as these buff types; the engine
    // used to ignore them, computing HP/MP on the equipment ratio alone.
    const maxHpBuff = (ratioBoost, flatBoost = 0) => ({
        uniqueHrid: '/buff_uniques/max_hitpoints_guild_buff',
        typeHrid: '/buff_types/max_hitpoints',
        ratioBoost,
        ratioBoostLevelBonus: 0,
        flatBoost,
        flatBoostLevelBonus: 0,
        duration: 60 * NS,
    });
    const maxMpBuff = (ratioBoost) => ({
        uniqueHrid: '/buff_uniques/max_manapoints_guild_buff',
        typeHrid: '/buff_types/max_manapoints',
        ratioBoost,
        ratioBoostLevelBonus: 0,
        flatBoost: 0,
        flatBoostLevelBonus: 0,
        duration: 60 * NS,
    });

    test('folds a +2% guild max-hitpoints buff into max HP', () => {
        const unit = new CombatUnit();
        unit.staminaLevel = 165;
        unit.combatDetails.combatStats.maxHitpoints = 500;
        unit.addBuff(maxHpBuff(0.02), 0);
        unit.updateCombatDetails();
        // (10*(10+165) + 500) * (1 + 0.02) = 2250 * 1.02 = 2295
        expect(unit.combatDetails.maxHitpoints).toBe(2295);
    });

    test('without the buff, max HP runs on the base alone (the old value)', () => {
        const unit = new CombatUnit();
        unit.staminaLevel = 165;
        unit.combatDetails.combatStats.maxHitpoints = 500;
        unit.updateCombatDetails();
        expect(unit.combatDetails.maxHitpoints).toBe(2250);
    });

    test('a +2% guild max-manapoints buff folds into max MP', () => {
        const unit = new CombatUnit();
        unit.intelligenceLevel = 100;
        unit.combatDetails.combatStats.maxManapoints = 0;
        unit.addBuff(maxMpBuff(0.02), 0);
        unit.updateCombatDetails();
        // (10*(10+100) + 0) * 1.02 = 1100 * 1.02 = 1122
        expect(unit.combatDetails.maxManapoints).toBe(1122);
    });

    test('a flat max-hitpoints buff adds inside the ratio, matching the game', () => {
        const unit = new CombatUnit();
        unit.staminaLevel = 165;
        unit.combatDetails.combatStats.maxHitpoints = 500;
        unit.addBuff(maxHpBuff(0.02, 100), 0);
        unit.updateCombatDetails();
        // (10*(10+165) + 500 + 100) * 1.02 = 2350 * 1.02 = 2397
        expect(unit.combatDetails.maxHitpoints).toBe(2397);
    });

    test('half a point of max HP or MP rounds up, as at the start of a recorded labyrinth fight', () => {
        // The fight's opening message: 150 in every level, 322.5 HP and MP from gear, 1923/1923 on both bars
        const opening = { level: 150, gear: 322.5, maxHitpoints: 1923, maxManapoints: 1923 };
        const unit = new CombatUnit();
        unit.staminaLevel = opening.level;
        unit.intelligenceLevel = opening.level;
        unit.combatDetails.combatStats.maxHitpoints = opening.gear;
        unit.combatDetails.combatStats.maxManapoints = opening.gear;
        unit.updateCombatDetails();
        expect(unit.combatDetails.maxHitpoints).toBe(opening.maxHitpoints);
        expect(unit.combatDetails.maxManapoints).toBe(opening.maxManapoints);
    });

    test('less than half a point of max HP still rounds down', () => {
        const unit = new CombatUnit();
        unit.staminaLevel = 150;
        unit.combatDetails.combatStats.maxHitpoints = 322.4;
        unit.updateCombatDetails();
        expect(unit.combatDetails.maxHitpoints).toBe(1922);
    });

    test('repeated updateCombatDetails does not re-accumulate the buff', () => {
        const unit = new CombatUnit();
        unit.staminaLevel = 165;
        unit.combatDetails.combatStats.maxHitpoints = 500;
        unit.addBuff(maxHpBuff(0.02), 0);
        unit.updateCombatDetails();
        unit.updateCombatDetails();
        unit.updateCombatDetails();
        expect(unit.combatDetails.maxHitpoints).toBe(2295);
    });
});

/**
 * Threat decides which party member a monster's swing lands on, so a taunt has
 * to raise it. The ratio branch used to add onto the equipment contribution
 * alone, dropping the 100-point baseline the zero-ratio branch kept.
 */
describe('threat with a /buff_types/threat boost', () => {
    /**
     * A threat buff in the shape the engine stores.
     * @param {number} ratioBoost - Ratio boost
     * @param {number} [flatBoost] - Flat boost
     * @returns {Object}
     */
    function threatBuff(ratioBoost, flatBoost = 0) {
        return {
            uniqueHrid: '/buff_uniques/provoke',
            typeHrid: '/buff_types/threat',
            ratioBoost,
            ratioBoostLevelBonus: 0,
            flatBoost,
            flatBoostLevelBonus: 0,
            duration: 60 * NS,
        };
    }

    /**
     * A player with no equipment, so baseThreat is the bare 100.
     * @returns {Player}
     */
    function barePlayer() {
        return new Player();
    }

    test('an unbuffed player carries the 100-point baseline', () => {
        const player = barePlayer();
        player.updateCombatDetails();

        expect(player.combatDetails.combatStats.threat).toBe(100);
    });

    test('a ratio boost raises threat instead of collapsing it', () => {
        const player = barePlayer();
        player.addBuff(threatBuff(0.3), 0);

        // Was 30 — the taunt made its caster the LEAST likely target
        expect(player.combatDetails.combatStats.threat).toBeCloseTo(130, 9);
    });

    test('a flat boost still adds on top of the baseline', () => {
        const player = barePlayer();
        player.addBuff(threatBuff(0, 50), 0);

        expect(player.combatDetails.combatStats.threat).toBeCloseTo(150, 9);
    });

    test('ratio and flat combine, and a rebuild does not re-accumulate', () => {
        const player = barePlayer();
        player.addBuff(threatBuff(0.5, 20), 0);
        player.updateCombatDetails();
        player.updateCombatDetails();

        expect(player.combatDetails.combatStats.threat).toBeCloseTo(170, 9);
    });
});

/**
 * Fury pools with the other damage and accuracy buffs rather than multiplying
 * on top of them.
 *
 * Measured against the live client: with `d = 0.036` of other damage buff and
 * `f = 0.16` of Fury, the game reported a stab max damage of 1471.721, which
 * is `base × (1 + d + f)` exactly; `base × (1 + d) × (1 + f)` is 1478.809.
 *
 * The engine used to invent `/buff_types/fury_damage` and
 * `/buff_types/fury_accuracy` so it could give Fury its own factor. Those types
 * exist nowhere in the game's own `combatBuffMap` — it keys Fury by its unique
 * hrid and types it as an ordinary damage/accuracy buff — and that divergence
 * is what hid the bug: the stat-check panel folds the game's buff map straight
 * into a sim unit, so the folded path read Fury additively and agreed with the
 * game, while every real simulation built Fury itself and took the extra
 * factor. The last test here pins the two paths together so they cannot drift
 * apart again.
 */
describe('Fury is in the same pool as the other damage and accuracy buffs', () => {
    const GEAR_ACCURACY = 0.11;
    const GEAR_DAMAGE = 0.19;
    const OTHER = 0.036;
    const FURY_STACKS = 4;
    const FURY_PER_STACK = 0.04;
    const FURY = FURY_STACKS * FURY_PER_STACK;

    /**
     * A wire-shaped buff entry, keyed by unique hrid and typed as the game types it.
     * @param {string} uniqueHrid - The buff's unique hrid
     * @param {string} typeHrid - The buff's type hrid
     * @param {number} ratioBoost - Ratio boost
     * @returns {Object} The entry
     */
    const entry = (uniqueHrid, typeHrid, ratioBoost) => ({
        uniqueHrid,
        typeHrid,
        ratioBoost,
        ratioBoostLevelBonus: 0,
        flatBoost: 0,
        flatBoostLevelBonus: 0,
        startTime: 0,
        duration: 60 * NS,
    });

    /**
     * A unit with levels and gear ratios, before any buff.
     * @returns {CombatUnit} The unit
     */
    function baseUnit() {
        const unit = new CombatUnit();
        unit.attackLevel = 100;
        unit.meleeLevel = 90;
        unit.rangedLevel = 80;
        unit.magicLevel = 70;
        unit.defenseLevel = 60;
        for (const style of ['stab', 'slash', 'smash', 'ranged', 'magic']) {
            unit.combatDetails.combatStats[style + 'Accuracy'] = GEAR_ACCURACY;
            unit.combatDetails.combatStats[style + 'Damage'] = GEAR_DAMAGE;
        }
        unit.combatDetails.combatStats.defensiveDamage = GEAR_DAMAGE;
        return unit;
    }

    /**
     * The accuracy and damage numbers a comparison is about.
     * @param {CombatUnit} unit - The unit to read
     * @returns {Object} The rating and max-damage keys
     */
    const ratings = (unit) => {
        const keys = [
            'stabAccuracyRating',
            'slashAccuracyRating',
            'smashAccuracyRating',
            'rangedAccuracyRating',
            'magicAccuracyRating',
            'stabMaxDamage',
            'slashMaxDamage',
            'smashMaxDamage',
            'rangedMaxDamage',
            'magicMaxDamage',
            'defensiveMaxDamage',
        ];
        return Object.fromEntries(keys.map((key) => [key, unit.combatDetails[key]]));
    };

    test('a Fury stack adds to the other buffs instead of multiplying them', () => {
        const unit = baseUnit();
        unit.combatBuffs['/buff_uniques/berserk'] = entry('/buff_uniques/berserk', '/buff_types/damage', OTHER);
        unit.combatBuffs['/buff_uniques/precision'] = entry('/buff_uniques/precision', '/buff_types/accuracy', OTHER);
        unit.updateFuryBuffs(FURY_STACKS, FURY_PER_STACK, 0, 60 * NS);

        const damageBase = (10 + 90) * (1 + GEAR_DAMAGE);
        expect(unit.combatDetails.stabMaxDamage).toBeCloseTo(damageBase * (1 + OTHER + FURY), 9);
        expect(unit.combatDetails.stabMaxDamage).not.toBeCloseTo(damageBase * (1 + OTHER) * (1 + FURY), 3);

        const accuracyBase = (10 + 100) * (1 + GEAR_ACCURACY);
        expect(unit.combatDetails.stabAccuracyRating).toBeCloseTo(accuracyBase * (1 + OTHER + FURY), 9);
    });

    test('with no other buff of the type, Fury is the whole pool', () => {
        const unit = baseUnit();
        unit.updateFuryBuffs(FURY_STACKS, FURY_PER_STACK, 0, 60 * NS);

        expect(unit.combatDetails.magicMaxDamage).toBeCloseTo((10 + 70) * (1 + GEAR_DAMAGE) * (1 + FURY), 9);
    });

    test('dropping the stacks takes Fury back out of the pool', () => {
        const unit = baseUnit();
        unit.updateFuryBuffs(FURY_STACKS, FURY_PER_STACK, 0, 60 * NS);
        unit.updateFuryBuffs(0, 0, 0, 0);

        expect(unit.combatDetails.stabMaxDamage).toBeCloseTo((10 + 90) * (1 + GEAR_DAMAGE), 9);
    });

    test('the sim-built Fury and the folded live buff map produce the same stats', () => {
        // The fold, as `monster-stat-check-ui.js` does it: the game's own
        // combatBuffMap copied onto a sim unit, then a plain stat rebuild.
        const built = baseUnit();
        built.combatBuffs['/buff_uniques/berserk'] = entry('/buff_uniques/berserk', '/buff_types/damage', OTHER);
        built.combatBuffs['/buff_uniques/precision'] = entry('/buff_uniques/precision', '/buff_types/accuracy', OTHER);
        built.updateFuryBuffs(FURY_STACKS, FURY_PER_STACK, 0, 60 * NS);

        const wireBuffMap = {
            '/buff_uniques/berserk': entry('/buff_uniques/berserk', '/buff_types/damage', OTHER),
            '/buff_uniques/precision': entry('/buff_uniques/precision', '/buff_types/accuracy', OTHER),
            '/buff_uniques/fury_damage': entry('/buff_uniques/fury_damage', '/buff_types/damage', FURY),
            '/buff_uniques/fury_accuracy': entry('/buff_uniques/fury_accuracy', '/buff_types/accuracy', FURY),
        };
        const folded = baseUnit();
        folded.combatBuffs = { ...wireBuffMap };
        folded.updateCombatDetails();

        expect(ratings(folded)).toEqual(ratings(built));
    });
});
