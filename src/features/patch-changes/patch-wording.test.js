/**
 * Changes in words, on the paths and scales of the live server's game data.
 */

import { describe, test, expect } from 'vitest';
import { AFTER_PATCH } from '../../__fixtures__/wire/patch-tables.js';
import { cutTables, diffValue } from './patch-tables.js';
import { describeChange } from './patch-wording.js';

/** Every buff type of the live game data of December 24, 2026, by what its flat boost counts */
const PLAIN = [
    ...['armor', 'tenacity', 'threat', 'water_resistance', 'nature_resistance', 'fire_resistance'],
    ...['dragonbreath_resistance', 'action_level', 'alchemy_level', 'attack_level', 'brewing_level'],
    ...['cheesesmithing_level', 'cooking_level', 'crafting_level', 'defense_level', 'enhancing_level'],
    ...['foraging_level', 'intelligence_level', 'magic_level', 'melee_level', 'milking_level', 'ranged_level'],
    ...['stamina_level', 'tailoring_level', 'woodcutting_level'],
];
const SHARE = [
    ...['accuracy', 'action_speed', 'alchemy_success', 'artisan', 'attack_speed', 'blessed', 'cast_speed'],
    ...['combat_drop_rate', 'critical_damage', 'critical_rate', 'damage', 'damage_taken', 'efficiency'],
    ...['elemental_thorns', 'evasion', 'expose', 'fire_amplify', 'gathering', 'gourmet', 'healing_amplify'],
    ...['hp_regen', 'life_steal', 'mp_regen', 'nature_amplify', 'physical_amplify', 'physical_thorns'],
    ...['processing', 'retaliation', 'water_amplify', 'wisdom'],
];

const say = (before, after) =>
    diffValue(before, after).map((change) => describeChange(change, (hrid) => `<${hrid.split('/').pop()}>`));
const buff = (type, more) => [{ uniqueHrid: '/buff_uniques/x', typeHrid: `/buff_types/${type}`, ...more }];

describe('buffs', () => {
    test.each(PLAIN)('%s counts points or levels, however small the number', (type) => {
        const said = say(buff(type, { flatBoostLevelBonus: 0.2 }), buff(type, { flatBoostLevelBonus: 0.3 }));
        expect(said).toEqual([`${type.replace(/_/g, ' ')} per level: 0.2 -> 0.3`]);
    });

    test.each(SHARE)('%s is a share, however large the number', (type) => {
        const said = say(buff(type, { flatBoost: 0.5 }), buff(type, { flatBoost: 1.5 }));
        expect(said).toEqual([`${type.replace(/_/g, ' ')}: 50% -> 150%`]);
    });

    test('a ratio is a share of any stat, and a time is in seconds', () => {
        expect(say(buff('armor', { ratioBoost: 0.2 }), buff('armor', { ratioBoost: 0.3 }))).toEqual([
            'armor: 20% -> 30%',
        ]);
        expect(say(buff('armor', { duration: 12e9 }), buff('armor', { duration: 15e9 }))).toEqual([
            'armor duration: 12 s -> 15 s',
        ]);
    });
});

test('no number of the game data comes out in nanoseconds or under the name of a field', () => {
    const { names: _names, bonusSteps: _steps, monsters: _monsters, ...tables } = cutTables(AFTER_PATCH);
    const more = (value) => {
        if (typeof value === 'number') return value * 2;
        if (Array.isArray(value)) return value.map(more);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, more(inner)]));
    };
    const lines = Object.values(tables).flatMap((table) =>
        Object.values(table).flatMap((entry) => say(entry, more(entry)))
    );
    expect(lines.length).toBeGreaterThan(100);
    for (const line of lines.filter((text) => !/vendor price|coin>|enhancing cost|^\d+:/.test(text))) {
        expect(line).not.toMatch(/undefined|\[object|NaN|\d,\d{3},\d{3}|[a-z][A-Z]|\//);
    }
});

test('rows that came and went, words and yes or no', () => {
    const drop = { itemHrid: '/items/log', dropRate: 0.05, minCount: 1, maxCount: 1 };
    const alchemy = (more) => ({ alchemyDetail: { bulkMultiplier: 2, ...more } });
    expect(say(alchemy({}), alchemy({ transmuteDropTable: [drop], isCoinifiable: true }))).toEqual([
        'transmute, <log>: new (5%)',
        'can be coinified: no -> yes',
    ]);
    expect(say(alchemy({ decomposeItems: [{ itemHrid: '/items/log', count: 3 }] }), alchemy({}))).toEqual([
        'decompose, <log>: removed',
    ]);
    expect(
        say({ consumableDetail: {} }, { equipmentDetail: { combatStats: { damageType: '/damage_types/fire' } } })
    ).toEqual(['damage type: none -> fire']);
});
