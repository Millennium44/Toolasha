/**
 * Game data on either side of the Constellation patch, cut down to what tells the rules apart. The field names are
 * the game's own, and so are the versions and times: `before` is the live data of 2026-11-28, `after` the live data
 * the patch came up with.
 */

import { countingRules, labyrinthRulesNow, rulesStamp } from '../features/combat/labyrinth-rules.js';

const monster = (maxHitpoints) => ({
    hrid: '/monsters/cyclops',
    name: 'Cyclops',
    isLabyrinthMonster: true,
    combatDetails: { maxHitpoints, combatStats: { attackInterval: 3_000_000_000, stabAccuracy: 0.1 } },
    abilities: [{ abilityHrid: '/abilities/smack', level: 40, minDifficultyTier: 0 }],
});

/** A trigger as an ability carries it */
const trigger = (dependencyHrid) => ({
    dependencyHrid,
    conditionHrid: '/combat_trigger_conditions/current_hp',
    comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
    value: 1,
});

/** A build as the recorder saves it: what `captureReplayInputs` gives */
export const savedBuild = () => ({
    version: 1,
    playerDTO: {
        hrid: 'player1',
        attackLevel: 100,
        equipment: { '/equipment_types/main_hand': { hrid: '/items/gobo_stabber', enhancementLevel: 7 } },
        food: [{ hrid: '/items/donut', triggers: [] }],
        drinks: [],
        abilities: [
            { hrid: '/abilities/puncture', level: 40, triggers: [trigger('/combat_trigger_dependencies/self')] },
            null,
        ],
        houseRooms: { '/house_rooms/armory': 3, '/house_rooms/gym': 0 },
        talismans: [{ slotIndex: 0, modifiers: [{ hrid: '/talisman_modifiers/ability_damage', grade: 4 }] }],
    },
    crates: ['/items/advanced_coffee_crate'],
    communityBuffs: { mooPass: false, comExp: 5, comDrop: 2 },
    labyrinthCombatBuffs: [{ typeHrid: '/buff_types/damage', ratioBoost: 0.05 }],
    fullAbilities: true,
});

const data = (over) => ({
    combatMonsterDetailMap: { '/monsters/cyclops': monster(1400) },
    abilityDetailMap: {
        '/abilities/smack': {
            name: 'Smack',
            manaCost: 12,
            abilityEffects: [{ damageRatio: 0.6 }],
            defaultCombatTriggers: [trigger('/combat_trigger_dependencies/targeted_enemy')],
        },
        '/abilities/puncture': { name: 'Puncture', manaCost: 40, abilityEffects: [{ damageRatio: 0.9 }] },
    },
    itemDetailMap: {
        '/items/gobo_stabber': { name: 'Gobo Stabber', equipmentDetail: { combatStats: { stabAccuracy: 0.05 } } },
    },
    houseRoomDetailMap: {
        '/house_rooms/armory': {
            name: 'Armory',
            actionBuffs: [{ typeHrid: '/buff_types/defense_level', flatBoost: 1 }],
        },
        '/house_rooms/gym': { name: 'Gym', actionBuffs: [{ typeHrid: '/buff_types/attack_level', flatBoost: 1 }] },
    },
    labyrinthCrateDetailMap: {
        '/items/advanced_coffee_crate': [{ typeHrid: '/buff_types/attack_level', flatBoost: 10 }],
    },
    talismanModifierDetailMap: {
        '/talisman_modifiers/ability_damage': {
            name: 'Ability Damage',
            keys: ['AbilityDamage'],
            gradeValues: [0.01, 0.015, 0.02, 0.025, 0.03, 0.04],
            weight: 1,
            sortIndex: 2,
        },
    },
    combatTriggerDependencyDetailMap: Object.fromEntries(
        [
            ['self', true],
            ['targeted_enemy', true],
            ['all_enemies', false],
        ].map(([name, isSingleTarget]) => [
            `/combat_trigger_dependencies/${name}`,
            { hrid: `/combat_trigger_dependencies/${name}`, name, isSingleTarget, isMultiTarget: !isSingleTarget },
        ])
    ),
    enhancementLevelTotalBonusMultiplierTable: [0, 1, 2.1, 3.3],
    ...over,
});

export const beforePatchData = () =>
    data({
        gameVersion: 'v1.20260927.0',
        versionTimestamp: '2026-11-28T19:47:26Z',
        actionDetailMap: { '/actions/combat/fly': {} },
    });

export const afterPatchData = (over) =>
    data({
        gameVersion: 'v1.20261223.0',
        versionTimestamp: '2026-12-24T02:06:56.826282972Z',
        actionDetailMap: { '/actions/combat/fly': {}, '/actions/combat/constellation_temple': {} },
        ...over,
    });

/** The stamp a fight gets under this data */
export const stampFor = (clientData, fight) => rulesStamp(labyrinthRulesNow(clientData), fight);

/** The same outcome record with every count also filed under the rules of this data */
export const countedUnder = (clientData, totals) => {
    const rules = countingRules(labyrinthRulesNow(clientData));
    return Object.fromEntries(
        Object.entries(totals).map(([key, bucket]) => [
            key,
            { ...bucket, byRules: { [rules.keyFor(bucket.subjectHrid)]: { ...bucket } } },
        ])
    );
};
