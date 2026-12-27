/**
 * The enhancing "Experience" figure.
 *
 * Every XP formula downstream reads `1 + experienceBonus / 100`, and the per-skill gear experience multiplies
 * with Wisdom (2026-12-04 patch), so the figure is the product's excess over 1, not the sum.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const character = vi.hoisted(() => ({
    equipment: new Map(),
    settings: {},
    characterData: {},
}));

vi.mock('../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key in character.settings ? character.settings[key] : fallback),
        isFeatureEnabled: () => false,
    },
}));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));

const ITEMS = {
    '/items/wisdom_necklace': {
        name: 'Wisdom Necklace',
        itemLevel: 1,
        equipmentDetail: { type: '/equipment_types/neck', noncombatStats: { skillingExperience: 0.1 } },
    },
    '/items/necklace_of_wisdom': {
        name: 'Necklace Of Wisdom',
        itemLevel: 1,
        equipmentDetail: { type: '/equipment_types/neck', noncombatStats: { skillingExperience: 0.03 } },
    },
    '/items/enhancers_cape': {
        name: "Enhancer's Cape",
        itemLevel: 1,
        equipmentDetail: { type: '/equipment_types/back', noncombatStats: { enhancingExperience: 0.03 } },
    },
};

vi.mock('../core/data-manager.js', () => ({
    default: {
        getSkills: () => [{ skillHrid: '/skills/enhancing', level: 42 }],
        getInitClientData: () => ({ itemDetailMap: ITEMS }),
        getHouseRoomLevel: () => 0,
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getAchievementBuffRatioBoost: () => 0,
        getActionDrinkSlots: () => [],
        getEquipment: () => character.equipment,
        getCurrentCharacterId: () => 'c1',
        getPersonalBuffFlatBoost: () => 0,
        get characterData() {
            return character.characterData;
        },
    },
}));

vi.mock('./action-context.js', () => {
    const mod = { resolveActionContext: () => ({ equipment: character.equipment, drinks: [] }) };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});

const { getAutoDetectedParams, getEnhancingParams, resetDetectedSettingsCache } =
    await import('./enhancement-config.js');

beforeEach(() => {
    resetDetectedSettingsCache();
    character.settings = { enhanceSim_autoDetect: true };
    character.characterData = {};
    character.equipment = new Map([
        ['/item_locations/neck', { itemHrid: '/items/wisdom_necklace', enhancementLevel: 0 }],
        ['/item_locations/back', { itemHrid: '/items/enhancers_cape', enhancementLevel: 0 }],
    ]);
});

describe('detected enhancing experience', () => {
    test('they multiply, 1.1 x 1.03 = 1.133', () => {
        const params = getAutoDetectedParams();
        expect(params.experienceBonus).toBeCloseTo(13.3, 9);
        expect(params.skillExperienceBonus).toBeCloseTo(3, 9);
        expect(params.wisdomExperienceBonus).toBeCloseTo(10, 9);
        // The per-slot breakdown says which part of each item is Wisdom and which is skill experience
        const cape = params.slotBreakdown.find((slot) => slot.name === "Enhancer's Cape");
        expect(cape.skillExperience).toBeCloseTo(3, 9);
    });

    test('a character with no skill experience is unchanged', () => {
        character.equipment = new Map([
            ['/item_locations/neck', { itemHrid: '/items/wisdom_necklace', enhancementLevel: 0 }],
        ]);
        expect(getAutoDetectedParams().experienceBonus).toBeCloseTo(10, 9);
    });

    test('an action_experience buff and MooPass Wisdom are counted', () => {
        character.characterData = {
            mooPassActionTypeBuffsMap: {
                '/action_types/enhancing': [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.05 }],
            },
            guildActionTypeBuffsMap: {
                '/action_types/enhancing': [{ typeHrid: '/buff_types/action_experience', ratioBoost: 0.02 }],
            },
        };
        // Wisdom 15% x (cape 3% + buff 2%)
        expect(getAutoDetectedParams().experienceBonus).toBeCloseTo((1.15 * 1.05 - 1) * 100, 9);
    });

    test('an untouched manual bench counts a worn Necklace of Wisdom, as detection does', () => {
        character.equipment = new Map([
            ['/item_locations/neck', { itemHrid: '/items/necklace_of_wisdom', enhancementLevel: 0 }],
        ]);
        expect(getAutoDetectedParams().experienceBonus).toBeCloseTo(3, 9);
        character.settings = { enhanceSim_autoDetect: false };
        expect(getEnhancingParams().experienceBonus).toBeCloseTo(3, 9);
    });

    test('the manual bench follows the same rule', () => {
        character.settings = { enhanceSim_autoDetect: false };
        const params = getEnhancingParams();
        expect(params.experienceBonus).toBeCloseTo(
            ((1 + params.wisdomExperienceBonus / 100) * (1 + params.skillExperienceBonus / 100) - 1) * 100,
            9
        );
    });
});
