/**
 * Finisher (2026-12-13 test-server patch): Taurus Slasher and its refined copy carry `combatStats.finisher: 0.3`,
 * "+30% damage to enemies below 50% HP" in the patch notes. Every number here is exact: the attacker always
 * crits with no crit damage, so its roll has one value, and accuracy dwarfs evasion, so it always lands.
 */

import { describe, test, expect, afterEach } from 'vitest';

import CombatUtilities from './combat-utilities.js';
import { setGameData } from './game-data.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import { gameData } from './dragon-planet.fixture.js';

const SEED = 20261213;

function stats(overrides = {}) {
    return {
        combatStyleHrid: '/combat_styles/stab',
        damageType: '/damage_types/physical',
        physicalAmplify: 0,
        armorPenetration: 0,
        physicalThorns: 0,
        elementalThorns: 0,
        // Always a crit with no crit damage: min equals max, so the roll is exactly the max
        criticalRate: 1,
        criticalDamage: 0,
        taskDamage: 0,
        damageTaken: 0,
        autoAttackDamage: 0,
        abilityDamage: 0,
        lifeSteal: 0,
        manaLeech: 0,
        retaliation: 0,
        ...overrides,
    };
}

/** A unit with 10,000 max HP, a 500 stab max hit, and `hitpoints` left */
function unit({ hitpoints = 10000, armor = 0, ...statOverrides } = {}) {
    return {
        hrid: 'unit',
        isPlayer: false,
        combatDetails: {
            currentHitpoints: hitpoints,
            maxHitpoints: 10000,
            stabAccuracyRating: 1e12,
            stabMaxDamage: 500,
            stabEvasionRating: 1,
            smashEvasionRating: 1,
            totalArmor: armor,
            defensiveMaxDamage: 300,
            combatStats: stats(statOverrides),
        },
        addHitpoints: () => 0,
        addManapoints: () => 0,
    };
}

const SLASHER = { finisher: 0.3 };

/** A stab ability at twice the auto attack's max, no flat part */
const ABILITY = {
    combatStyleHrid: '/combat_styles/stab',
    damageType: '/damage_types/physical',
    damageFlat: 0,
    damageRatio: 2,
    bonusAccuracyRatio: 0,
    armorDamageRatio: 0,
};

function hit(attacker, target, abilityEffect = null) {
    seedSimRng(SEED);
    return CombatUtilities.processAttack(attacker, target, abilityEffect);
}

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('Finisher in the damage roll', () => {
    test('an auto attack on a target one hitpoint below half deals 30% more: 500 -> 650', () => {
        expect(hit(unit(), unit({ hitpoints: 4999 })).damageDone).toBe(500);
        expect(hit(unit(SLASHER), unit({ hitpoints: 4999 })).damageDone).toBe(650);
    });

    test('exactly half is not below half: no bonus', () => {
        expect(hit(unit(SLASHER), unit({ hitpoints: 5000 })).damageDone).toBe(500);
        expect(hit(unit(SLASHER), unit({ hitpoints: 10000 })).damageDone).toBe(500);
    });

    test('the target is read before the hit lands: a blow that takes it below half gets no bonus', () => {
        const target = unit({ hitpoints: 5400 });
        expect(hit(unit(SLASHER), target).damageDone).toBe(500);
        expect(target.combatDetails.currentHitpoints).toBe(4900);
        // The next blow finds it below half
        expect(hit(unit(SLASHER), target).damageDone).toBe(650);
    });

    test('abilities take it too: 1,000 -> 1,300', () => {
        const target = (hitpoints) => unit({ hitpoints });
        expect(hit(unit(), target(4000), ABILITY).damageDone).toBe(1000);
        expect(hit(unit(SLASHER), target(4000), ABILITY).damageDone).toBe(1300);
        expect(hit(unit(SLASHER), target(5000), ABILITY).damageDone).toBe(1000);
    });

    test('it comes before armor: 100 armor halves 650 to 325 (250 without)', () => {
        expect(hit(unit(), unit({ hitpoints: 4999, armor: 100 })).damageDone).toBe(250);
        expect(hit(unit(SLASHER), unit({ hitpoints: 4999, armor: 100 })).damageDone).toBe(325);
    });

    test("thorns get none of the defender's own Finisher, even with the attacker below half", () => {
        const thorny = (finisher) => unit({ physicalThorns: 0.5, finisher });
        const plain = hit(unit({ hitpoints: 4000 }), thorny(0));
        const slasher = hit(unit({ hitpoints: 4000 }), thorny(0.3));
        expect(plain.thornDamageDone).toBeGreaterThan(0);
        expect(slasher.thornDamageDone).toBe(plain.thornDamageDone);
    });

    test("retaliation answers the wielder's bigger blow, as it answers every other attacker bonus", () => {
        // Retaliation is built from the attacker's pre-mitigation roll (combat-utilities: premitigatedDamage =
        // damageRoll, capped at 5x the defender's defensive max), taskDamage and Ability Damage included, so a
        // Finisher hit draws a bigger answer too. Same seed: Finisher draws no random number of its own.
        const defender = () => {
            const target = unit({ hitpoints: 4000, retaliation: 0.5 });
            target.combatDetails.smashAccuracyRating = 1e12;
            return target;
        };
        const plain = hit(unit(), defender()).retaliationDamageDone;
        const slasher = hit(unit(SLASHER), defender()).retaliationDamageDone;
        expect(plain).toBeGreaterThan(0);
        expect(slasher).toBeGreaterThan(plain);
    });

    test('a unit with no finisher key (a monster, an older stub) is unaffected', () => {
        const attacker = unit();
        expect('finisher' in attacker.combatDetails.combatStats).toBe(false);
        expect(hit(attacker, unit({ hitpoints: 4000 })).damageDone).toBe(500);
    });
});

describe('Finisher from the worn weapon', () => {
    // Taurus Slasher's finisher is the test server's value (initClientData 2026-12-13); its other stats are this
    // fixture's own. The game lists no finisher in combatEnhancementBonuses, so enhancing does not grow it.
    const slasher = (hrid) => ({
        hrid,
        equipmentDetail: {
            type: '/equipment_types/two_hand',
            combatStats: {
                combatStyleHrids: ['/combat_styles/slash'],
                damageType: '/damage_types/physical',
                attackInterval: 4e9,
                slashAccuracy: 0.5,
                slashDamage: 0.8,
                finisher: 0.3,
            },
            combatEnhancementBonuses: { slashAccuracy: 0.02, slashDamage: 0.02 },
        },
    });

    function wearing(hrid, enhancementLevel) {
        const data = gameData({ rules: true });
        data.itemDetailMap['/items/taurus_slasher'] = slasher('/items/taurus_slasher');
        data.itemDetailMap['/items/taurus_slasher_refined'] = slasher('/items/taurus_slasher_refined');
        data.enhancementLevelTotalBonusMultiplierTable = Array.from({ length: 21 }, (_, level) => level * 2);
        setGameData(data);
        const player = Player.createFromDTO({
            hrid: 'p',
            staminaLevel: 100,
            intelligenceLevel: 100,
            attackLevel: 100,
            meleeLevel: 100,
            defenseLevel: 100,
            rangedLevel: 1,
            magicLevel: 1,
            equipment: hrid ? { '/equipment_types/two_hand': { hrid, enhancementLevel } } : {},
            food: [null, null, null],
            drinks: [null, null, null],
            abilities: [null, null, null, null, null],
            houseRooms: {},
            debuffOnLevelGap: 0,
        });
        player.zoneBuffs = null;
        player.extraBuffs = [];
        player.updateCombatDetails();
        return player.combatDetails.combatStats;
    }

    test('Taurus Slasher +7 gives exactly 0.3, its enhanced stats still growing', () => {
        const combatStats = wearing('/items/taurus_slasher', 7);
        expect(combatStats.finisher).toBe(0.3);
        expect(combatStats.slashDamage).toBeCloseTo(0.8 + 14 * 0.02, 10);
    });

    test('the refined copy gives 0.3 as well; nothing worn gives 0', () => {
        expect(wearing('/items/taurus_slasher_refined', 0).finisher).toBe(0.3);
        expect(wearing(null, 0).finisher).toBe(0);
    });
});
