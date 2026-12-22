/**
 * The manual bench reads Wisdom Tea from the same drinks it detects the enhancing tea from: the ones that will
 * actually buff the next action. The real action-context runs here, so an empty slot is filtered as in play.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const character = vi.hoisted(() => ({ inventory: [], drinks: [] }));

vi.mock('../core/config.js', () => ({
    default: { getSettingValue: (key, fallback) => fallback, isFeatureEnabled: () => false },
}));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutSnapshot: () => ({ getSnapshotDrinksForSkill: () => null, getSnapshotForSkill: () => null }),
}));
vi.mock('./game-server.js', () => ({ isTestServer: () => false, liveGameOrigin: (o) => o }));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getSkills: () => [{ skillHrid: '/skills/enhancing', level: 100 }],
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/wisdom_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.12 }] },
                },
            },
        }),
        getHouseRoomLevel: () => 0,
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getAchievementBuffRatioBoost: () => 0,
        getActionDrinkSlots: () => character.drinks,
        getEquipment: () => new Map(),
        getInventory: () => character.inventory,
        getCurrentCharacterId: () => 'a',
        getCurrentActions: () => [],
        getPersonalBuffFlatBoost: () => 0,
        characterData: {},
    },
}));

const { getEnhancingParams, resetDetectedSettingsCache } = await import('./enhancement-config.js');

describe('manual bench Wisdom Tea', () => {
    beforeEach(() => {
        resetDetectedSettingsCache();
        character.drinks = [{ itemHrid: '/items/wisdom_tea' }, null, null];
        character.inventory = [];
    });

    test('a slotted tea that has run out adds no experience', () => {
        expect(getEnhancingParams().teaWisdomBonus).toBe(0);
    });

    test('a tea in stock still counts', () => {
        character.inventory = [{ itemHrid: '/items/wisdom_tea', count: 5 }];
        expect(getEnhancingParams().teaWisdomBonus).toBeGreaterThanOrEqual(12);
    });
});
