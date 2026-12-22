/**
 * Wisdom and a skill's own experience on the two servers.
 *
 * Live adds them (1 + Wisdom + skill XP). The test server's 2026-12-04 patch made the per-skill gear experience
 * a separate Action Experience bonus that multiplies with Wisdom, `(1 + Wisdom) * (1 + skill XP)`.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    gameData: { itemDetailMap: {} },
    characterData: {},
    equipment: new Map(),
    drinks: [],
    personalMap: {},
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getMooPassBuffs: () => [],
        getPersonalBuffFlatBoost: () => 0,
        get personalActionTypeBuffsMap() {
            return state.personalMap;
        },
        get characterData() {
            return state.characterData;
        },
    },
}));

vi.mock('./action-context.js', () => {
    const mod = { resolveActionContext: () => ({ equipment: state.equipment, drinks: state.drinks }) };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});

const { calculateExperienceMultiplier } = await import('./experience-parser.js');
const { describeExperienceFactors, experienceBonusPercent, experienceMultiplier } =
    await import('./action-experience.js');

const onTestServer = () => vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });

beforeEach(() => {
    // 10% Wisdom from a necklace, 3% crafting experience from an Artificer Cape
    state.gameData = {
        itemDetailMap: {
            '/items/wisdom_necklace': {
                name: 'Wisdom Necklace',
                equipmentDetail: {
                    type: '/equipment_types/neck',
                    noncombatStats: { skillingExperience: 0.1 },
                    combatStats: { combatExperience: 0.1 },
                },
            },
            '/items/artificer_cape': {
                name: 'Artificer Cape',
                equipmentDetail: { type: '/equipment_types/back', noncombatStats: { craftingExperience: 0.03 } },
            },
        },
    };
    state.equipment = new Map([
        ['/item_locations/neck', { itemHrid: '/items/wisdom_necklace', enhancementLevel: 0 }],
        ['/item_locations/back', { itemHrid: '/items/artificer_cape', enhancementLevel: 0 }],
    ]);
    state.drinks = [];
    state.characterData = {};
    state.personalMap = {};
});

afterEach(() => vi.unstubAllGlobals());

describe('calculateExperienceMultiplier', () => {
    test('live: Wisdom and crafting experience add (1.13)', () => {
        const result = calculateExperienceMultiplier('/skills/crafting', '/action_types/crafting');
        expect(result.totalMultiplier).toBeCloseTo(1.13, 9);
        expect(result.bonusPercent).toBeCloseTo(13, 9);
        expect(result.multiplies).toBe(false);
        expect(describeExperienceFactors(result)).toBe('');
    });

    test('test server: they multiply (1.133)', () => {
        onTestServer();
        const result = calculateExperienceMultiplier('/skills/crafting', '/action_types/crafting');
        expect(result.totalMultiplier).toBeCloseTo(1.133, 9);
        expect(result.bonusPercent).toBeCloseTo(13.3, 9);
        expect(describeExperienceFactors(result)).toBe('Wisdom x1.100 x Skill XP x1.030');
        // The parts the breakdown lists are unchanged
        expect(result.totalWisdom).toBeCloseTo(10, 9);
        expect(result.charmExperience).toBeCloseTo(3, 9);
    });

    test('combat experience stays additive on the test server', () => {
        onTestServer();
        state.gameData.itemDetailMap['/items/melee_charm'] = {
            name: 'Melee Charm',
            equipmentDetail: { type: '/equipment_types/charm', combatStats: { meleeExperience: 0.03 } },
        };
        state.equipment.set('/item_locations/charm', { itemHrid: '/items/melee_charm', enhancementLevel: 0 });
        const result = calculateExperienceMultiplier('/skills/melee', '/action_types/combat');
        expect(result.totalMultiplier).toBeCloseTo(1.13, 9);
        expect(result.multiplies).toBe(false);
    });

    test('test server: an action_experience buff joins the gear part; live ignores it', () => {
        state.characterData = {
            guildActionTypeBuffsMap: {
                '/action_types/crafting': [{ typeHrid: '/buff_types/action_experience', ratioBoost: 0.02 }],
            },
        };
        expect(calculateExperienceMultiplier('/skills/crafting', '/action_types/crafting').totalMultiplier).toBeCloseTo(
            1.13,
            9
        );
        onTestServer();
        const result = calculateExperienceMultiplier('/skills/crafting', '/action_types/crafting');
        expect(result.totalMultiplier).toBeCloseTo(1.1 * 1.05, 9);
        expect(result.charmBreakdown.map((entry) => entry.name)).toContain('Buffs');
    });
});

describe('experienceMultiplier / experienceBonusPercent', () => {
    test('both servers, with zero parts', () => {
        expect(experienceMultiplier(0, 0, '/action_types/milking')).toBe(1);
        expect(experienceBonusPercent(0, 0, '/action_types/milking')).toBe(0);
        onTestServer();
        expect(experienceMultiplier(0, 0, '/action_types/milking')).toBe(1);
        expect(experienceMultiplier(20, 0, '/action_types/milking')).toBeCloseTo(1.2, 12);
        expect(experienceBonusPercent(10, 3, '/action_types/milking')).toBeCloseTo(13.3, 9);
    });
});
