/**
 * `refreshCombatDetails` skips a rebuild when no buff changed. A skip that should not have happened leaves a unit
 * fighting on old stats, so every way a unit's stats can move is checked against a forced rebuild.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import Monster from './monster.js';
import Player from './player.js';
import { setGameData } from './game-data.js';

const SECOND = 1e9;
const buff = (unique, type, ratioBoost, flatBoost = 0, duration = 10 * SECOND) => ({
    uniqueHrid: `/buff_uniques/${unique}`,
    typeHrid: `/buff_types/${type}`,
    ratioBoost,
    flatBoost,
    duration,
});

const monsterData = (extra = {}) => ({
    experience: 10,
    enrageTime: 0,
    abilities: [],
    combatDetails: {
        staminaLevel: 50,
        intelligenceLevel: 50,
        attackLevel: 50,
        meleeLevel: 50,
        defenseLevel: 50,
        rangedLevel: 50,
        magicLevel: 50,
        attackInterval: 3e9,
        combatStats: {
            combatStyleHrids: ['/combat_styles/smash'],
            damageType: '/damage_types/physical',
            attackInterval: 3e9,
            armor: 20,
            ...extra,
        },
    },
});

const player = () =>
    Player.createFromDTO({
        staminaLevel: 100,
        intelligenceLevel: 100,
        attackLevel: 100,
        meleeLevel: 100,
        defenseLevel: 100,
        rangedLevel: 100,
        magicLevel: 100,
        hrid: 'player1',
        equipment: {},
        food: [],
        drinks: [],
        abilities: [],
        houseRooms: {},
        debuffOnLevelGap: 0,
    });

/** The unit's stats must be what a forced rebuild gives */
function expectCurrent(unit) {
    const held = structuredClone(unit.combatDetails);
    unit.updateCombatDetails();
    expect(held).toEqual(structuredClone(unit.combatDetails));
}

beforeEach(() => {
    setGameData({
        combatMonsterDetailMap: { '/monsters/a': monsterData(), '/monsters/b': monsterData({ parry: 0.2 }) },
        dragonPlanetRules: true,
        talismansEnabled: false,
        itemDetailMap: {},
    });
});

describe.each([
    ['player', () => player()],
    ['zone monster', () => new Monster('/monsters/a', 2)],
    ['labyrinth monster', () => new Monster('/monsters/a', 0, 180)],
])('%s', (_name, make) => {
    test('stats follow every buff change', () => {
        const unit = make();
        unit.reset(0);
        expectCurrent(unit);
        const other = {};
        unit.addBuff(buff('one', 'armor', 0.1, 5), 0, unit);
        expectCurrent(unit);
        unit.addBuff(buff('two', 'armor', 0.07, 3, 3 * SECOND), 0, unit);
        unit.addBuff(buff('three', 'evasion', 0.3), 0, unit);
        unit.addBuff(buff('four', 'defense_level', 0.05, 2), 0, other);
        unit.addBuff(buff('five', 'defense_level', 0.03, 1), 0, other);
        expectCurrent(unit);
        const armor = unit.combatDetails.totalArmor;
        unit.addBuff(buff('one', 'armor', 0.05, 5), 1, unit);
        expect(unit.combatDetails.totalArmor).toBeLessThan(armor);
        expectCurrent(unit);
        unit.removeExpiredBuffs(4 * SECOND);
        expectCurrent(unit);
        unit.updateFuryBuffs(3, 0.02, 0, 15 * SECOND);
        expectCurrent(unit);
        unit.updateFuryBuffs(4, 0.02, 0, 15 * SECOND);
        expectCurrent(unit);
        unit.updateFuryBuffs(0, 0.02, 0, 0);
        unit.clearBuffs();
        expectCurrent(unit);
    });

    test('a curse cleared by hand comes back while its buff still runs', () => {
        const unit = make();
        unit.reset(0);
        unit.addBuff(buff('curse', 'damage_taken', 0, 0.1), 0, {});
        expect(unit.combatDetails.combatStats.damageTaken).toBeCloseTo(0.1);
        unit.clearCCs();
        expect(unit.combatDetails.combatStats.damageTaken).toBe(0);
        unit.refreshCombatDetails();
        expect(unit.combatDetails.combatStats.damageTaken).toBeCloseTo(0.1);
    });

    test('renewing a buff at the same strength does not rebuild', () => {
        const unit = make();
        unit.reset(0);
        unit.addBuff(buff('one', 'armor', 0.1, 5), 0, unit);
        const rebuild = vi.spyOn(unit, 'updateCombatDetails');
        unit.addBuff(buff('one', 'armor', 0.1, 5), SECOND, unit);
        expect(rebuild).not.toHaveBeenCalled();
        unit.addBuff(buff('one', 'armor', 0.2, 5), SECOND, unit);
        expect(rebuild).toHaveBeenCalledTimes(1);
    });
});

test('one monster kind never carries another kind or level of stats', () => {
    const a = new Monster('/monsters/a', 0);
    const b = new Monster('/monsters/b', 0);
    const deep = new Monster('/monsters/a', 0, 200);
    for (const unit of [a, b, deep]) unit.reset(0);
    expect(a.combatDetails.combatStats.parry).toBe(0);
    expect(b.combatDetails.combatStats.parry).toBe(0.2);
    expect(deep.combatDetails.attackLevel).toBe(100);
    a.addBuff(buff('one', 'critical_rate', 0, 0.5), 0, a);
    const fresh = new Monster('/monsters/a', 0);
    fresh.reset(0);
    expect(fresh.combatDetails.combatStats.criticalRate).toBe(0);
});

test('new game data gives new monster stats', () => {
    new Monster('/monsters/a', 0).reset(0);
    setGameData({ combatMonsterDetailMap: { '/monsters/a': monsterData({ armor: 99 }) }, dragonPlanetRules: true });
    const unit = new Monster('/monsters/a', 0);
    unit.reset(0);
    expect(unit.combatDetails.combatStats.armor).toBe(99);
});
