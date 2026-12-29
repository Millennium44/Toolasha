/**
 * Tests for Efficiency Utilities
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const character = vi.hoisted(() => ({
    skills: [],
    equipment: new Map(),
    itemDetailMap: {},
    achievementBoost: 0,
    personalBoost: 0,
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getSkills: () => character.skills,
        getInitClientData: () => ({ itemDetailMap: character.itemDetailMap }),
        getPersonalBuffFlatBoost: () => character.personalBoost,
        getAchievementBuffFlatBoost: () => character.achievementBoost,
        characterData: {},
    },
}));

vi.mock('./action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({ equipment: character.equipment, drinks: [] }),
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});

vi.mock('./community-buffs.js', () => ({
    getCommunityGatheringQuantity: () => 0,
}));

vi.mock('./house-efficiency.js', () => ({
    calculateHouseEfficiency: () => 0,
}));

const {
    calculateEfficiencyBreakdown,
    calculateEfficiencyMultiplier,
    stackAdditive,
    getActionEfficiencyContext,
    canStartAction,
} = await import('./efficiency.js');

describe('calculateEfficiencyMultiplier', () => {
    test('calculates multiplier from efficiency percentage', () => {
        expect(calculateEfficiencyMultiplier(0)).toBe(1);
        expect(calculateEfficiencyMultiplier(50)).toBe(1.5);
        expect(calculateEfficiencyMultiplier(100)).toBe(2);
        expect(calculateEfficiencyMultiplier(150)).toBe(2.5);
        expect(calculateEfficiencyMultiplier(250)).toBe(3.5);
    });

    test('handles null/undefined as 0%', () => {
        expect(calculateEfficiencyMultiplier(null)).toBe(1);
        expect(calculateEfficiencyMultiplier(undefined)).toBe(1);
    });

    test('handles fractional efficiency', () => {
        expect(calculateEfficiencyMultiplier(33.5)).toBe(1.335);
    });
});

describe('calculateEfficiencyBreakdown', () => {
    test('calculates level efficiency with action level bonus', () => {
        const result = calculateEfficiencyBreakdown({
            requiredLevel: 10,
            skillLevel: 15,
            actionLevelBonus: 2,
        });

        expect(result.effectiveRequirement).toBe(12);
        expect(result.effectiveLevel).toBe(15);
        expect(result.levelEfficiency).toBe(3);
        expect(result.totalEfficiency).toBe(3);
    });

    test('includes tea skill level bonus in effective level', () => {
        const result = calculateEfficiencyBreakdown({
            requiredLevel: 20,
            skillLevel: 18,
            teaSkillLevelBonus: 5,
        });

        // The tea is added to the real skill level, so 18 + 5 = 23 against a
        // requirement of 20 is +3% — the two levels below the requirement are
        // spent closing the gap, not credited on top of it
        expect(result.effectiveRequirement).toBe(20);
        expect(result.effectiveLevel).toBe(23);
        expect(result.levelEfficiency).toBe(3);
    });

    test('a tea that does not close the gap earns nothing', () => {
        const result = calculateEfficiencyBreakdown({
            requiredLevel: 30,
            skillLevel: 10,
            teaSkillLevelBonus: 2,
        });

        // 10 + 2 is still twenty levels short of the requirement
        expect(result.effectiveRequirement).toBe(30);
        expect(result.effectiveLevel).toBe(12);
        expect(result.levelEfficiency).toBe(0);
    });

    test('and a tea that closes it exactly earns nothing either', () => {
        const result = calculateEfficiencyBreakdown({
            requiredLevel: 20,
            skillLevel: 17,
            teaSkillLevelBonus: 3,
        });

        expect(result.effectiveLevel).toBe(20);
        expect(result.levelEfficiency).toBe(0);
    });

    test('stacks efficiency sources additively', () => {
        const result = calculateEfficiencyBreakdown({
            requiredLevel: 10,
            skillLevel: 12,
            houseEfficiency: 6,
            equipmentEfficiency: 4,
            teaEfficiency: 2.5,
            communityEfficiency: 3,
            achievementEfficiency: 1,
        });

        expect(result.levelEfficiency).toBe(2);
        expect(result.totalEfficiency).toBeCloseTo(18.5, 6);
    });

    test('handles missing inputs with defaults', () => {
        const result = calculateEfficiencyBreakdown({});

        expect(result.effectiveRequirement).toBe(0);
        expect(result.effectiveLevel).toBe(0);
        expect(result.levelEfficiency).toBe(0);
        expect(result.totalEfficiency).toBe(0);
    });
});

describe('canStartAction', () => {
    test('Artisan Tea (+5 base, scaled to +6 by 20% drink concentration) blocks a recipe exactly 6 levels below the boosted level', () => {
        // 65 skill level, requirement 60: without the buff this clears by 5.
        // Artisan Tea raises the requirement by floor(5 * 1.2) = 6, so it no longer does.
        expect(canStartAction({ requiredLevel: 60, skillLevel: 65, actionLevelBonus: 5 * 1.2 })).toBe(false);
        // One level higher clears it again.
        expect(canStartAction({ requiredLevel: 60, skillLevel: 66, actionLevelBonus: 5 * 1.2 })).toBe(true);
    });

    test('floors a fractional boosted skill level', () => {
        // 60 base + 4.9 tea skill levels = 64.9, floored to 64 — one short of 65
        expect(canStartAction({ requiredLevel: 65, skillLevel: 60, teaSkillLevelBonus: 4.9 })).toBe(false);
        expect(canStartAction({ requiredLevel: 65, skillLevel: 60, teaSkillLevelBonus: 5.0 })).toBe(true);
    });

    test('truncates a fractional action-level buff toward zero rather than rounding or ceiling', () => {
        // 5.9 truncates to 5, not 6 — the requirement only rises by 5
        expect(canStartAction({ requiredLevel: 60, skillLevel: 65, actionLevelBonus: 5.9 })).toBe(true);
        expect(canStartAction({ requiredLevel: 60, skillLevel: 65, actionLevelBonus: 6.0 })).toBe(false);
    });

    test('meets the requirement exactly', () => {
        expect(canStartAction({ requiredLevel: 40, skillLevel: 40 })).toBe(true);
    });
});

describe('stackAdditive', () => {
    test('adds any number of bonuses', () => {
        const rows = [
            ['the JSDoc example', [10, 20, 5], 35],
            ['a single bonus', [10], 10],
            ['two bonuses', [15, 25], 40],
            ['many bonuses', [5, 10, 15, 20, 25], 75],
            ['zero bonuses', [0, 0, 0], 0],
            ['a negative bonus', [10, -5, 15], 20],
            ['decimal bonuses', [10.5, 20.3, 5.2], 36],
        ];
        const failures = rows
            // Only the decimal row may miss by a rounding error
            .filter(([name, bonuses, total]) => {
                const got = stackAdditive(...bonuses);
                return name === 'decimal bonuses' ? !(Math.abs(got - total) < 0.05) : got !== total;
            })
            .map(([name, bonuses, total]) => `${name}: expected ${total}, got ${stackAdditive(...bonuses)}`);

        expect(failures).toEqual([]);
        expect(rows.length).toBe(7);
    });
});

describe('getActionEfficiencyContext — gathering quantity', () => {
    const MILKING = {
        type: '/action_types/milking',
        baseTimeCost: 10e9,
        levelRequirement: { level: 1, skillHrid: '/skills/milking' },
    };

    const gatheringGloves = {
        name: 'Gathering Gloves',
        equipmentDetail: {
            type: '/equipment_types/hands',
            noncombatStats: { gatheringQuantity: 0.02 },
        },
    };

    beforeEach(() => {
        character.skills = [{ skillHrid: '/skills/milking', level: 1 }];
        character.equipment = new Map();
        character.itemDetailMap = { '/items/gathering_gloves': gatheringGloves };
        character.achievementBoost = 0;
        character.personalBoost = 0;
    });

    test('equipment gatheringQuantity is added to totalGathering, not dropped', () => {
        character.equipment = new Map([['/item_locations/hands', { itemHrid: '/items/gathering_gloves' }]]);

        const ctx = getActionEfficiencyContext(MILKING, { isProduction: false });

        expect(ctx.totalGathering).toBeCloseTo(0.02, 9);
        expect(ctx.gatheringDetails.equipmentGathering).toBeCloseTo(0.02, 9);
    });

    test('equipment gathering stacks additively with the other three sources', () => {
        character.equipment = new Map([['/item_locations/hands', { itemHrid: '/items/gathering_gloves' }]]);
        character.achievementBoost = 0.02;
        character.personalBoost = 0.18;

        const ctx = getActionEfficiencyContext(MILKING, { isProduction: false });

        // community mocked to 0, tea empty, achievement 0.02, personal 0.18, equipment 0.02
        expect(ctx.totalGathering).toBeCloseTo(0.22, 9);
    });

    test('production actions still ignore gathering entirely (equipment included or not)', () => {
        character.equipment = new Map([['/item_locations/hands', { itemHrid: '/items/gathering_gloves' }]]);

        const ctx = getActionEfficiencyContext({ ...MILKING, type: '/action_types/cooking' }, { isProduction: true });

        expect(ctx.totalGathering).toBe(0);
        expect(ctx.gatheringDetails).toBeNull();
    });

    test('no equipment leaves totalGathering at 0', () => {
        const ctx = getActionEfficiencyContext(MILKING, { isProduction: false });

        expect(ctx.totalGathering).toBe(0);
        expect(ctx.gatheringDetails.equipmentGathering).toBe(0);
    });
});
