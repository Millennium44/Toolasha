/** The drink slots the optimizer's tea search gets, and the experience gear the Simulator can pick. */

import { beforeEach, describe, expect, test } from 'vitest';
import dataManager from '../../core/data-manager.js';
import { findOptimalTeas } from '../../utils/tea-optimizer.js';
import { buildEnhancementLevelMap } from '../../utils/loadout-scraper.js';
import { buildAchievableEquipment, getItemsForSlot, optimizeSkill } from './skilling-optimizer-engine.js';

const POUCH = '/item_locations/pouch';
const gear = (name, type, noncombatStats, combatStats = {}, level = 1) => ({
    hrid: `/items/${name}`,
    name,
    itemLevel: level,
    equipmentDetail: {
        type: `/equipment_types/${type}`,
        noncombatStats,
        noncombatEnhancementBonuses: {},
        combatStats,
        levelRequirements: [{ skillHrid: '/skills/total_level', level }],
    },
});
const tea = (name, typeHrid, ratioBoost, flatBoost = 0) => ({
    hrid: `/items/${name}`,
    name,
    consumableDetail: { buffs: [{ typeHrid: `/buff_types/${typeHrid}`, ratioBoost, flatBoost }] },
});

beforeEach(() => {
    const items = [
        gear('small_pouch', 'pouch', {}, { foodSlots: 1 }),
        gear('large_pouch', 'pouch', {}, { drinkSlots: 1 }, 500),
        gear('giant_pouch', 'pouch', {}, { drinkSlots: 2 }, 750),
        gear('guzzling_pouch', 'pouch', { drinkConcentration: 0.1 }, { drinkSlots: 2 }, 1250),
        gear('cooking_charm', 'charm', { cookingExperience: 0.02 }),
        gear('milking_charm', 'charm', { milkingExperience: 0.02 }),
        gear('necklace_of_wisdom', 'neck', { skillingExperience: 0.03 }),
        tea('efficiency_tea', 'efficiency', 0, 0.1),
        tea('wisdom_tea', 'wisdom', 0, 0.12),
        tea('cooking_tea', 'cooking_level', 0, 3),
        tea('gourmet_tea', 'gourmet', 0, 0.12),
    ];
    dataManager.initClientData = {
        itemDetailMap: Object.fromEntries(items.map((item) => [item.hrid, item])),
        actionDetailMap: {
            '/actions/cooking/stew': {
                hrid: '/actions/cooking/stew',
                name: 'Stew',
                type: '/action_types/cooking',
                baseTimeCost: 10e9,
                levelRequirement: { skillHrid: '/skills/cooking', level: 1 },
                experienceGain: { skillHrid: '/skills/cooking', value: 10 },
                inputItems: [],
                outputItems: [],
            },
        },
        houseRoomDetailMap: {},
        communityBuffTypeDetailMap: {},
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, level) => level),
    };
    dataManager.characterSkills = [
        { skillHrid: '/skills/cooking', level: 40 },
        { skillHrid: '/skills/total_level', level: 900 },
    ];
    dataManager.characterEquipment = new Map();
    dataManager.characterHouseRooms = new Map();
    dataManager.characterData = {};
});

/** What the Optimize button does with no loadout chosen in Compare (an empty map), for the XP goal */
function optimalTeas(owned, loadout = new Map()) {
    const result = optimizeSkill('Cooking', 40);
    const equipment = buildAchievableEquipment(result.slots, new Map(owned), loadout);
    return {
        equipment,
        teas: findOptimalTeas('Cooking', 'xp', null, null, null, null, equipment, null, 40).optimal.teas,
    };
}

describe('the pouch the optimal teas are searched with', () => {
    test('is the owned one with the most drink slots, when no loadout is compared', () => {
        const { equipment, teas } = optimalTeas([
            ['/items/small_pouch', 0],
            ['/items/large_pouch', 5],
            ['/items/giant_pouch', 2],
        ]);
        expect(equipment.get(POUCH)).toEqual({ itemHrid: '/items/giant_pouch', enhancementLevel: 2 });
        expect(teas).toHaveLength(3);
    });

    test('is found when it is worn, not in the bag', () => {
        dataManager.characterItems = [
            { itemHrid: '/items/giant_pouch', enhancementLevel: 3, count: 1, itemLocationHrid: POUCH },
            { itemHrid: '/items/small_pouch', count: 1, itemLocationHrid: '/item_locations/inventory' },
        ];
        const { equipment, teas } = optimalTeas(buildEnhancementLevelMap());
        expect(equipment.get(POUCH)).toEqual({ itemHrid: '/items/giant_pouch', enhancementLevel: 3 });
        expect(teas).toHaveLength(3);
    });

    test('is not one the character cannot wear yet', () => {
        const owned = [
            ['/items/large_pouch', 0],
            ['/items/guzzling_pouch', 0],
        ];
        expect(optimalTeas(owned).equipment.get(POUCH).itemHrid).toBe('/items/large_pouch');
        dataManager.characterSkills[1].level = 1300;
        expect(optimalTeas(owned).equipment.get(POUCH).itemHrid).toBe('/items/guzzling_pouch');
    });

    test('is the compared loadout’s own, none included', () => {
        const loadout = new Map([['/item_locations/charm', { itemHrid: '/items/cooking_charm', enhancementLevel: 0 }]]);
        const { equipment, teas } = optimalTeas([['/items/giant_pouch', 0]], loadout);
        expect(equipment.has(POUCH)).toBe(false);
        expect(teas).toHaveLength(1);
    });

    test('is none when none is owned, or only one that helps no tea', () => {
        expect(optimalTeas([]).equipment.has(POUCH)).toBe(false);
        expect(optimalTeas([['/items/small_pouch', 0]]).equipment.has(POUCH)).toBe(false);
    });
});

describe('the gear the Simulator can pick', () => {
    const names = (slot, skill = 'Cooking') => getItemsForSlot(`/item_locations/${slot}`, skill).map((i) => i.name);

    test('includes what adds experience to the skill, and only to that skill', () => {
        expect(names('charm')).toEqual(['cooking_charm']);
        expect(names('charm', 'Milking')).toEqual(['milking_charm']);
        expect(names('neck')).toEqual(['necklace_of_wisdom']);
    });

    test('includes the pouch that makes teas stronger, not one that only holds food', () => {
        expect(names('pouch')).toEqual(['guzzling_pouch']);
    });
});
