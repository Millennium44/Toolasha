/**
 * Epiphany (talisman Special line) in the tea optimizer: a chance to double an action's XP, so every XP/hr it
 * reports is (1 + chance) times the plain one, as the action panel shows it.
 */
import { describe, test, expect, vi } from 'vitest';

const state = vi.hoisted(() => ({ gameData: null, skills: [], equipment: new Map() }));
const prices = vi.hoisted(() => ({ byHrid: {} }));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getSkills: () => state.skills,
        getEquipment: () => state.equipment,
        getHouseRooms: () => new Map(),
        getCurrentActions: () => [],
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        characterData: {},
    },
}));
vi.mock('./experience-parser.js', () => ({
    calculateExperienceMultiplier: (_skill, _type, context) => ({
        totalWisdom: 0,
        breakdown: { consumableWisdom: 0 },
        charmExperience: 0,
        // As the real parser answers: the chance, apart from its own total
        epiphany: context?.equipment?.epiphany || 0,
    }),
}));
vi.mock('./market-data.js', () => ({
    getPricingMode: () => 'ask',
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => prices.byHrid[hrid] ?? null,
    getItemPriceInfo: (hrid) => ({ price: prices.byHrid[hrid] ?? null, source: 'book', estimated: false }),
}));

const { calculateSkillPerformance, findOptimalTeas } = await import('./tea-optimizer.js');

const wearing = (epiphany) => Object.assign(new Map(), { epiphany });

describe('Epiphany in the tea optimizer', () => {
    test('a skilling action earns (1 + chance) times the XP', () => {
        state.gameData = {
            itemDetailMap: { '/items/flour': {}, '/items/bread': {} },
            actionDetailMap: {
                '/actions/cooking/bread': {
                    type: '/action_types/cooking',
                    name: 'Bread',
                    baseTimeCost: 10e9,
                    levelRequirement: { level: 50 },
                    experienceGain: { value: 10, skillHrid: '/skills/cooking' },
                    inputItems: [{ itemHrid: '/items/flour', count: 2 }],
                    outputItems: [{ itemHrid: '/items/bread', count: 1 }],
                },
            },
        };
        state.skills = [{ skillHrid: '/skills/cooking', level: 56 }];
        const plain = calculateSkillPerformance('cooking', wearing(0), [], 56);
        const talisman = calculateSkillPerformance('cooking', wearing(0.1), [], 56);
        expect(plain.xpPerHour).toBeGreaterThan(0);
        expect(talisman.xpPerHour).toBeCloseTo(plain.xpPerHour * 1.1, 9);
    });

    test('an alchemy item earns (1 + chance) times the XP', () => {
        const item = '/items/cheese';
        state.gameData = {
            itemDetailMap: {
                [item]: { itemLevel: 10, sellPrice: 5, alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 } },
                '/items/efficiency_tea': { name: 'Efficiency Tea', consumableDetail: { buffs: [] } },
                '/items/wisdom_tea': { name: 'Wisdom Tea', consumableDetail: { buffs: [] } },
            },
            actionDetailMap: {
                '/actions/alchemy/coinify': {
                    type: '/action_types/alchemy',
                    name: 'Coinify',
                    baseTimeCost: 20e9,
                    experienceGain: { value: 1, skillHrid: '/skills/alchemy' },
                },
            },
        };
        state.skills = [{ skillHrid: '/skills/alchemy', level: 56 }];
        const context = { actionType: 'coinify', itemHrid: item, enhancementLevel: 0, itemName: 'Cheese' };
        const score = (epiphany) => {
            state.equipment = wearing(epiphany);
            return findOptimalTeas('alchemy', 'xp', null, null, null, context).optimal.avgScore;
        };
        const plain = score(0);
        expect(plain).toBeGreaterThan(0);
        expect(score(0.1)).toBeCloseTo(plain * 1.1, 6);
    });
});
