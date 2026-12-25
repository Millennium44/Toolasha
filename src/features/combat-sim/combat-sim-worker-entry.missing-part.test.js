/**
 * A saved build that names an item, ability or house room the game data no longer has. The real worker entry and the
 * real engine run here: what the worker posts back is what every panel puts on its status line.
 */
import { beforeEach, describe, expect, test } from 'vitest';

const sent = [];
const consumable = { categoryHrid: '/item_categories/food', consumableDetail: { cooldownDuration: 1e9, buffs: [] } };
const gameData = {
    itemDetailMap: {
        '/items/sword': { equipmentDetail: { combatStats: { combatStyleHrids: ['/combat_styles/smash'] } } },
        // Belts were renamed: a build saved with either name still runs
        '/items/dragon_belt': { equipmentDetail: { combatStats: {} } },
        '/items/donut': consumable,
    },
    abilityDetailMap: {},
    houseRoomDetailMap: {},
    // Its one monster is not in the tables, so a run whose builds were accepted ends there, on the monster's error
    actionDetailMap: {
        '/actions/combat/fly': {
            buffs: [],
            combatZoneInfo: {
                fightInfo: {
                    randomSpawnInfo: {
                        maxSpawnCount: 1,
                        maxTotalStrength: 1,
                        spawns: [{ combatMonsterHrid: '/monsters/gone', rate: 1, strength: 1, difficultyTier: 0 }],
                    },
                },
            },
        },
    },
    combatMonsterDetailMap: {},
    enhancementLevelTotalBonusMultiplierTable: [0],
};
const build = (over) => ({
    hrid: 'player1',
    equipment: { '/equipment_types/main_hand': { hrid: '/items/sword', enhancementLevel: 5 } },
    food: [{ hrid: '/items/donut', triggers: [] }, null, null],
    drinks: [null, null, null],
    abilities: [null, null, null, null, null],
    houseRooms: {},
    ...over,
});
const LAB = { monsterHrid: '/monsters/gone', roomLevel: 20 };

beforeEach(async () => {
    sent.length = 0;
    globalThis.onmessage = null;
    globalThis.postMessage = (message) => sent.push(message);
    await import('./combat-sim-worker-entry.js');
    // The module installs its handler once, on first import
    handler ||= globalThis.onmessage;
});
let handler = null;

const errorFor = (over, message = {}) => {
    handler({
        data: {
            type: 'start_simulation',
            taskId: 1,
            gameData,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            simulationTimeLimit: 1e9,
            extraBuffs: [],
            playerDTOs: [build(over)],
            ...message,
        },
    });
    return sent.at(-1).error;
};
const saying = (what) =>
    `A build in this run uses ${what}, which is not in the game data. Replace or remove it, then run again.`;

describe('a build naming something the game data does not have', () => {
    test.each([
        [
            'equipment',
            { equipment: { '/equipment_types/neck': { hrid: '/items/old_necklace', enhancementLevel: 0 } } },
            'Old Necklace (/items/old_necklace)',
        ],
        ['food', { food: [null, { hrid: '/items/old_cake', triggers: [] }, null] }, 'Old Cake (/items/old_cake)'],
        ['a drink', { drinks: [{ hrid: '/items/tea', triggers: [] }] }, 'Tea (/items/tea)'],
        [
            'an ability',
            { abilities: [null, { hrid: '/abilities/old_strike', level: 5, triggers: [] }] },
            'Old Strike (/abilities/old_strike)',
        ],
        ['a house room', { houseRooms: { '/house_rooms/old_shed': 2 } }, 'Old Shed (/house_rooms/old_shed)'],
        ['a slot with no name', { equipment: { '/equipment_types/neck': {} } }, 'something with no name'],
    ])('%s is named in plain words', (_kind, over, what) => {
        expect(errorFor(over)).toBe(saying(what));
    });

    test('what still runs is not refused: a renamed belt, a room at level 0, food the Labyrinth takes away', () => {
        const accepted = 'No monster found for hrid: /monsters/gone';
        expect(errorFor({})).toBe(accepted);
        expect(errorFor({ equipment: { '/equipment_types/belt': { hrid: '/items/medium_talisman_belt' } } })).toBe(
            accepted
        );
        expect(errorFor({ houseRooms: { '/house_rooms/old_shed': 0 } })).toBe(accepted);
        const food = [{ hrid: '/items/old_cake', triggers: [] }];
        expect(errorFor({ food })).toContain('Old Cake');
        expect(errorFor({ food }, { labyrinth: LAB })).toBe(accepted);
    });
});
