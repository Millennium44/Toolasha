/**
 * `refreshCombatDetails` skips a rebuild when no buff changed. A skip that should not have happened leaves a unit
 * fighting on old stats, so every way a unit's stats can move is checked against a forced rebuild.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import Monster from './monster.js';
import Player from './player.js';
import { setGameData } from './game-data.js';
import { GuildTrialMonster, createTrialPlayers } from './guild-combat-simulator.js';

const SECOND = 1e9;
const buff = (unique, type, ratioBoost, flatBoost = 0, duration = 10 * SECOND) => ({
    uniqueHrid: `/buff_uniques/${unique}`,
    typeHrid: `/buff_types/${type}`,
    ratioBoost,
    flatBoost,
    duration,
});

const BUFF_TYPES = [
    ...['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'].map((name) => `${name}_level`),
    ...['physical', 'water', 'nature', 'fire', 'healing'].map((name) => `${name}_amplify`),
    ...['armor', 'water_resistance', 'nature_resistance', 'fire_resistance'],
    ...['max_hitpoints', 'max_manapoints', 'accuracy', 'damage', 'evasion', 'damage_taken', 'attack_speed'],
    ...['hp_regen', 'mp_regen', 'life_steal', 'physical_thorns', 'elemental_thorns', 'wisdom', 'critical_rate'],
    ...['critical_damage', 'cast_speed', 'combat_drop_rate', 'rare_find', 'combat_drop_quantity', 'threat'],
    ...['retaliation', 'tenacity', 'ability_haste'],
];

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

const BLADE = '/items/test_blade';
const BODY = '/items/test_body';
const gear = (type, combatStats, combatEnhancementBonuses = {}) => ({
    equipmentDetail: { type, combatStats, combatEnhancementBonuses },
});

const playerDTO = () => ({
    staminaLevel: 100,
    intelligenceLevel: 100,
    attackLevel: 100,
    meleeLevel: 100,
    defenseLevel: 100,
    rangedLevel: 100,
    magicLevel: 100,
    hrid: 'player1',
    equipment: {
        '/equipment_types/main_hand': { hrid: BLADE, enhancementLevel: 5 },
        '/equipment_types/body': { hrid: BODY, enhancementLevel: 0 },
    },
    food: [],
    drinks: [],
    abilities: [],
    houseRooms: {},
    debuffOnLevelGap: 0,
});
const player = () => Player.createFromDTO(playerDTO());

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
        enhancementLevelTotalBonusMultiplierTable: [0, 1, 2, 3, 4, 5],
        itemDetailMap: {
            [BLADE]: gear(
                '/equipment_types/main_hand',
                {
                    combatStyleHrids: ['/combat_styles/slash'],
                    damageType: '/damage_types/physical',
                    primaryTraining: '/skills/melee',
                    attackInterval: 2.5e9,
                    slashDamage: 0.4,
                },
                { slashDamage: 0.01 }
            ),
            [BODY]: gear('/equipment_types/body', {
                armor: 40,
                lifeSteal: 0.02,
                tenacity: 5,
                retaliation: 0.1,
                abilityHaste: 4,
                combatDropRate: 0.05,
            }),
        },
    });
});

describe.each([
    ['player', () => player()],
    ['zone monster', () => new Monster('/monsters/a', 2)],
    ['labyrinth monster', () => new Monster('/monsters/a', 0, 180)],
    ['trial boss', () => new GuildTrialMonster('/monsters/a', 5, 8)],
    ['trial player', () => createTrialPlayers([{ dto: playerDTO() }])[0]],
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

    test('expiration checks drop exactly what has run out, through random overlapping casts', () => {
        let state = 11;
        const roll = (n) => {
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return Math.floor((state / 2 ** 32) * n);
        };
        const unit = make();
        unit.reset(0);
        const casters = [unit, {}, {}];
        // unique → caster → when that caster's instance ends, kept beside the unit's own books
        const ends = new Map();
        let furyEnd = 0;
        let now = 0;
        for (let step = 0; step < 400; step++) {
            now += roll(3) * SECOND;
            const caster = roll(3);
            const name = ['armor', 'evasion', 'damage'][roll(3)];
            const duration = (1 + roll(12)) * SECOND;
            if (roll(10) === 0) {
                unit.updateFuryBuffs(1 + roll(5), 0.02, now, duration);
                furyEnd = now + duration;
            } else {
                unit.addBuff(buff(name, name, roll(3) * 0.1, roll(2), duration), now, casters[caster]);
                if (!ends.has(name)) ends.set(name, new Map());
                ends.get(name).set(caster, now + duration);
            }
            expectCurrent(unit);
            if (roll(2)) continue;
            unit.removeExpiredBuffs(now);
            const at = now;
            for (const [unique, byCaster] of ends) {
                const live = [...byCaster.values()].filter((end) => end > at);
                expect(unit.buffSources.get(`/buff_uniques/${unique}`)?.length ?? 0).toBe(live.length);
                expect(Boolean(unit.combatBuffs[`/buff_uniques/${unique}`])).toBe(live.length > 0);
            }
            expect(Boolean(unit.combatBuffs['/buff_uniques/fury_damage'])).toBe(furyEnd > now);
            expectCurrent(unit);
        }
    });

    test.each(BUFF_TYPES)('%s: a buff that starts, changes only its flat part, and ends', (type) => {
        const unit = make();
        unit.reset(0);
        const before = structuredClone(unit.combatDetails);
        const rebuild = vi.spyOn(unit, 'updateCombatDetails');
        unit.addBuff(buff('one', type, 0.1, 0.2), 0, unit);
        unit.addBuff(buff('one', type, 0.1, 0.3), 0, unit);
        expect(rebuild).toHaveBeenCalledTimes(2);
        expectCurrent(unit);
        unit.removeExpiredBuffs(11 * SECOND);
        expect(structuredClone(unit.combatDetails)).toEqual(before);
    });

    test('a buff that changes only its type rebuilds', () => {
        const unit = make();
        unit.reset(0);
        unit.addBuff(buff('one', 'armor', 0.1, 5), 0, unit);
        const armor = unit.combatDetails.totalArmor;
        unit.addBuff(buff('one', 'evasion', 0.1, 5), 0, unit);
        expect(unit.combatDetails.totalArmor).toBeLessThan(armor);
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

test('a buff with no usable duration is dropped at the next check, whatever is added after it', () => {
    const unit = player();
    unit.reset(0);
    unit.addBuff({ ...buff('bad', 'armor', 0.1), duration: undefined }, 0, unit);
    unit.addBuff(buff('good', 'armor', 0.2), 0, unit);
    unit.addBuff(buff('later', 'armor', 0.2, 0, 20 * SECOND), 0, unit);
    unit.removeExpiredBuffs(SECOND);
    expect(Object.keys(unit.combatBuffs).sort()).toEqual(['/buff_uniques/good', '/buff_uniques/later']);
    unit.removeExpiredBuffs(10 * SECOND);
    expect(Object.keys(unit.combatBuffs)).toEqual(['/buff_uniques/later']);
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

test('changed gear shows on the next rebuild', () => {
    const unit = player();
    unit.reset(0);
    const { totalArmor } = unit.combatDetails;
    const interval = unit.combatDetails.combatStats.attackInterval;
    expect(unit.combatDetails.combatStats.slashDamage).toBeCloseTo(0.45);
    unit.equipment['/equipment_types/body'] = null;
    unit.equipment['/equipment_types/main_hand'] = null;
    unit.updateCombatDetails();
    expect(unit.combatDetails.totalArmor).toBeCloseTo(totalArmor - 40);
    expect(unit.combatDetails.combatStats.attackInterval).toBeGreaterThan(interval);
    expect(unit.combatDetails.combatStats.slashDamage).toBe(0);
    expect(unit.combatDetails.combatStats.combatStyleHrid).toBe('/combat_styles/smash');
});
