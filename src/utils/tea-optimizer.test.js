/**
 * Tests for Tea Optimizer Utility
 *
 * Scoped to the pure, self-contained pieces (getRelevantTeas, getTeaBuffDescription).
 * findOptimalTeas/scoreEquipmentSetup/calculateSkillPerformance compose a dozen other
 * calculators (efficiency, experience, equipment, bonus-revenue, alchemy profit) behind
 * private helpers and are exercised end-to-end by their own feature/UI tests instead of
 * being re-mocked wholesale here.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { MARKET_TAX } from './profit-constants.js';
import expectedValueCalculator from '../features/market/expected-value-calculator.js';

const state = vi.hoisted(() => ({
    gameData: null,
    skills: [],
    equipment: new Map(),
    houseRooms: new Map(),
    actions: [],
    personalBuffs: {},
    characterData: {},
    experienceContexts: [],
}));
const prices = vi.hoisted(() => ({ byHrid: {}, estimated: new Set(), custom: new Set(), calls: {} }));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('./bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedalchemyProfitCalculator = await import('../features/market/alchemy-profit-calculator.js');
    return {
        ...original,
        // The real calculator, imported above for the tests that spy on it; read lazily, at call time
        expectedValueCalculator: () => original.expectedValueCalculator() || expectedValueCalculator,
        alchemyProfitCalculator: () => original.alchemyProfitCalculator() || mockedalchemyProfitCalculator.default,
    };
});

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getSkills: () => state.skills,
        getEquipment: () => state.equipment,
        getHouseRooms: () => state.houseRooms,
        getCurrentActions: () => state.actions,
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: (type, buff) => state.personalBuffs[`${type}|${buff}`] || 0,
        get characterData() {
            return state.characterData;
        },
    },
}));

// calculateAlchemyXpPerHour (and, incorrectly pre-fix, scoreEquipmentSetup's
// Alchemy and ordinary XP scoring reach the experience parser, which reads
// house rooms, community/personal buffs and guild data. This mock keeps those
// sources neutral while modeling equipment wisdom and skill-specific charm XP
// from whichever gear the scorer supplies.
vi.mock('./experience-parser.js', () => ({
    calculateExperienceMultiplier: (...args) => {
        state.experienceContexts.push(args);
        const equipment = args[2]?.equipment ?? state.equipment;
        let totalWisdom = 0;
        let charmExperience = 0;
        for (const item of equipment?.values?.() || []) {
            const stats = state.gameData?.itemDetailMap?.[item.itemHrid]?.equipmentDetail?.noncombatStats || {};
            totalWisdom += (stats.skillingExperience || 0) * 100;
            const skill = args[0]?.replace('/skills/', '');
            charmExperience += (stats[`${skill}Experience`] || 0) * 100;
        }
        return { totalWisdom, breakdown: { consumableWisdom: 0 }, charmExperience };
    },
}));

const alchemyCalc = vi.hoisted(() => ({ decompose: null, coinify: null, transmute: null, unrefine: null }));
vi.mock('../features/market/alchemy-profit-calculator.js', () => ({
    default: {
        calculateCoinifyProfit: (...args) => alchemyCalc.coinify?.(...args) ?? null,
        calculateDecomposeProfit: (...args) => alchemyCalc.decompose?.(...args) ?? null,
        calculateTransmuteProfit: (...args) => alchemyCalc.transmute?.(...args) ?? null,
        calculateUnrefineProfit: (...args) => alchemyCalc.unrefine?.(...args) ?? null,
    },
}));

// actionHasUnpricedMaterials needs the same distinction the real module draws: a price from a
// live order book, a price filled in from the game's value map (`estimated`), or none at all.
// The real module reaches through config/marketAPI/custom-price-overrides, which this file
// otherwise avoids wiring up (see file docblock).
vi.mock('./market-data.js', () => ({
    getPricingMode: () => 'ask',
    onProfitPriceInputsChange: () => {},
    getItemPrice: (itemHrid) => {
        prices.calls[itemHrid] = (prices.calls[itemHrid] || 0) + 1;
        return itemHrid in prices.byHrid ? prices.byHrid[itemHrid] : null;
    },
    getItemPriceInfo: (itemHrid) => {
        if (!(itemHrid in prices.byHrid)) return { price: null, source: null, estimated: false };
        const estimated = prices.estimated.has(itemHrid);
        const source = prices.custom.has(itemHrid) ? 'custom' : estimated ? 'value' : 'book';
        return { price: prices.byHrid[itemHrid], source, estimated };
    },
}));

const {
    getRelevantTeas,
    getTeaBuffDescription,
    actionHasUnpricedMaterials,
    skillGoldHasUnpricedMaterials,
    scoreEquipmentSetup,
    calculateSkillPerformance,
    findOptimalTeas,
    findXpFloorChoice,
    getSkillActionsForDisplay,
    resolveActiveAlchemyItemContext,
} = await import('./tea-optimizer.js');

const knownItems = [
    '/items/milking_tea',
    '/items/super_milking_tea',
    '/items/ultra_milking_tea',
    '/items/efficiency_tea',
    '/items/artisan_tea',
    '/items/wisdom_tea',
    '/items/gathering_tea',
    '/items/processing_tea',
    '/items/gourmet_tea',
    '/items/catalytic_tea',
];

beforeEach(() => {
    state.gameData = { itemDetailMap: Object.fromEntries(knownItems.map((hrid) => [hrid, {}])) };
    state.skills = [];
    state.equipment = new Map();
    state.houseRooms = new Map();
    state.actions = [];
    state.personalBuffs = {};
    state.characterData = {};
    state.experienceContexts = [];
    prices.byHrid = {};
    prices.estimated = new Set();
    prices.custom = new Set();
    prices.calls = {};
    alchemyCalc.decompose = null;
    alchemyCalc.coinify = null;
    alchemyCalc.transmute = null;
    alchemyCalc.unrefine = null;
});

describe('already-net container bonuses in tea scoring', () => {
    test.each(['milking', 'cheesesmithing'])('keeps container EV net for %s gold scoring', (skill) => {
        const actionHrid = `/actions/${skill}/${skill === 'milking' ? 'cow' : 'cheese'}`;
        const action = {
            type: `/action_types/${skill}`,
            baseTimeCost: 10e9,
            levelRequirement: { level: 1 },
            experienceGain: { value: 1 },
            rareDropTable: [{ itemHrid: '/items/small_meteorite_cache', minCount: 1, maxCount: 1, dropRate: 0.01 }],
            ...(skill === 'milking'
                ? { dropTable: [{ itemHrid: '/items/milk', minCount: 1, maxCount: 1, dropRate: 1 }] }
                : { inputItems: [], outputItems: [{ itemHrid: '/items/cheese', count: 1 }] }),
        };
        state.gameData = {
            itemDetailMap: {
                '/items/milk': { name: 'Milk' },
                '/items/cheese': { name: 'Cheese' },
                '/items/small_meteorite_cache': { name: 'Small Meteorite Cache', isOpenable: true },
            },
            actionDetailMap: { [actionHrid]: action },
        };
        prices.byHrid = { '/items/milk': 100, '/items/cheese': 100 };
        const ev = vi.spyOn(expectedValueCalculator, 'getCachedValue').mockReturnValue(200);
        try {
            const result = calculateSkillPerformance(skill, new Map(), [], 1);
            expect(result.goldPerHour).toBeCloseTo(36000 * (1 - MARKET_TAX) + 720, 6);
            expect(scoreEquipmentSetup(skill, 'gold', new Map(), 1)).toBeCloseTo(result.goldPerHour, 6);
        } finally {
            ev.mockRestore();
        }
    });
});

describe('getRelevantTeas', () => {
    test('artisan tea is production-only — never offered for a gathering skill', () => {
        // Confirmed by the maintainer 2026-08-29: the game does not let Artisan
        // buff gathering actions, so recommending it there scored combos on a
        // bonus that would never apply
        for (const skill of ['milking', 'foraging', 'woodcutting']) {
            for (const goal of ['xp', 'gold']) {
                expect(getRelevantTeas(skill, goal).generalTeas).not.toContain('/items/artisan_tea');
            }
        }
        expect(getRelevantTeas('cooking', 'gold').generalTeas).toContain('/items/artisan_tea');
        expect(getRelevantTeas('cheesesmithing', 'xp').generalTeas).toContain('/items/artisan_tea');
    });

    test('returns empty arrays without game data', () => {
        state.gameData = null;
        expect(getRelevantTeas('milking', 'xp')).toEqual({ skillTeas: [], generalTeas: [] });
    });

    test('gathering skill + gold goal includes gathering and processing teas', () => {
        const { skillTeas, generalTeas } = getRelevantTeas('milking', 'gold');
        expect(skillTeas).toEqual(['/items/milking_tea', '/items/super_milking_tea', '/items/ultra_milking_tea']);
        expect(generalTeas).toContain('/items/gathering_tea');
        expect(generalTeas).toContain('/items/processing_tea');
        expect(generalTeas).not.toContain('/items/artisan_tea'); // production-only, and milking gathers
        expect(generalTeas).not.toContain('/items/catalytic_tea'); // alchemy-only
    });

    test('alchemy skill swaps artisan tea for catalytic tea', () => {
        const { generalTeas } = getRelevantTeas('alchemy', 'gold');
        expect(generalTeas).toContain('/items/catalytic_tea');
        expect(generalTeas).not.toContain('/items/artisan_tea');
    });

    test('cooking/brewing + gold goal includes gourmet tea, gathering skills do not', () => {
        state.gameData.itemDetailMap['/items/cooking_tea'] = {};
        state.gameData.itemDetailMap['/items/super_cooking_tea'] = {};
        state.gameData.itemDetailMap['/items/ultra_cooking_tea'] = {};
        const cooking = getRelevantTeas('cooking', 'gold');
        expect(cooking.generalTeas).toContain('/items/gourmet_tea');

        const milking = getRelevantTeas('milking', 'gold');
        expect(milking.generalTeas).not.toContain('/items/gourmet_tea');
    });

    test('xp goal for cooking/brewing also shows gourmet tea', () => {
        const { generalTeas } = getRelevantTeas('brewing', 'xp');
        expect(generalTeas).toContain('/items/gourmet_tea');
    });

    test('filters out teas that do not exist in game data', () => {
        state.gameData = { itemDetailMap: {} };
        const { skillTeas, generalTeas } = getRelevantTeas('milking', 'gold');
        expect(skillTeas).toEqual([]);
        expect(generalTeas).toEqual([]);
    });

    test('wisdom tea is always included regardless of goal', () => {
        expect(getRelevantTeas('milking', 'xp').generalTeas).toContain('/items/wisdom_tea');
        expect(getRelevantTeas('milking', 'gold').generalTeas).toContain('/items/wisdom_tea');
    });
});

describe('findOptimalTeas respects available drink slots', () => {
    const cheeseTea = '/items/ultra_cheesesmithing_tea';
    const efficiencyTea = '/items/efficiency_tea';
    const wisdomTea = '/items/wisdom_tea';
    const pouchDetails = {
        '/items/small_pouch': { equipmentDetail: { combatStats: { foodSlots: 1 } } },
        '/items/medium_pouch': { equipmentDetail: { combatStats: { drinkSlots: 1 } } },
        '/items/large_pouch': { equipmentDetail: { combatStats: { drinkSlots: 1 } } },
        '/items/giant_pouch': { equipmentDetail: { combatStats: { drinkSlots: 2 } } },
        '/items/gluttonous_pouch': { equipmentDetail: { combatStats: { drinkSlots: 2 } } },
        '/items/guzzling_pouch': { equipmentDetail: { combatStats: { drinkSlots: 2 } } },
    };

    beforeEach(() => {
        const skillTeaHrids = ['/items/cheesesmithing_tea', '/items/super_cheesesmithing_tea', cheeseTea];
        const itemDetailMap = {
            ...pouchDetails,
            '/items/crab_pincer': {},
            '/items/pincer_gloves': {},
            [efficiencyTea]: {
                consumableDetail: {
                    usableInActionTypeMap: { '/action_types/cheesesmithing': true },
                    buffs: [
                        {
                            uniqueHrid: '/buff_uniques/efficiency_tea',
                            typeHrid: '/buff_types/efficiency',
                            flatBoost: 0.1,
                        },
                    ],
                },
            },
            [wisdomTea]: {
                consumableDetail: {
                    usableInActionTypeMap: { '/action_types/cheesesmithing': true },
                    buffs: [
                        { uniqueHrid: '/buff_uniques/wisdom_tea', typeHrid: '/buff_types/wisdom', flatBoost: 0.12 },
                    ],
                },
            },
            '/items/artisan_tea': {
                consumableDetail: {
                    usableInActionTypeMap: { '/action_types/cheesesmithing': true },
                    buffs: [
                        { uniqueHrid: '/buff_uniques/artisan_tea', typeHrid: '/buff_types/artisan', flatBoost: 0.1 },
                    ],
                },
            },
        };
        for (const [index, hrid] of skillTeaHrids.entries()) {
            itemDetailMap[hrid] = {
                consumableDetail: {
                    usableInActionTypeMap: { '/action_types/cheesesmithing': true },
                    buffs: [
                        {
                            uniqueHrid: '/buff_uniques/cheesesmithing_tea',
                            typeHrid: '/buff_types/cheesesmithing_level',
                            flatBoost: [3, 6, 8][index],
                        },
                        {
                            uniqueHrid: '/buff_uniques/cheesesmithing_tea',
                            typeHrid: '/buff_types/efficiency',
                            flatBoost: [0.02, 0.04, 0.06][index],
                        },
                    ],
                },
            };
        }
        state.gameData = {
            itemDetailMap,
            actionDetailMap: {
                '/actions/cheesesmithing/pincer_gloves': {
                    type: '/action_types/cheesesmithing',
                    function: '/action_functions/production',
                    category: '/action_categories/cheesesmithing/hands',
                    name: 'Pincer Gloves',
                    baseTimeCost: 60e9,
                    levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 25 },
                    experienceGain: { skillHrid: '/skills/cheesesmithing', value: 1600 },
                    inputItems: [{ itemHrid: '/items/crab_pincer', count: 2 }],
                    outputItems: [{ itemHrid: '/items/pincer_gloves', count: 1 }],
                },
            },
        };
        state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 100 }];
        prices.byHrid = { '/items/crab_pincer': 50, '/items/pincer_gloves': 100 };
    });

    test('current equipment with no pouch only evaluates one-drink combinations', () => {
        state.equipment = new Map();

        const result = findOptimalTeas('cheesesmithing', 'xp');

        expect(result.optimal.teas).toHaveLength(1);
        expect(result.combinationsEvaluated).toBe(6);
        expect(result.allResults.every((row) => row.teas.length <= 1)).toBe(true);
    });

    test.each([
        ['Small Pouch', '/items/small_pouch', 0, 1, 6],
        ['Medium Pouch at +20', '/items/medium_pouch', 20, 2, 18],
        ['Large Pouch', '/items/large_pouch', 0, 2, 18],
        ['Giant Pouch', '/items/giant_pouch', 0, 3, 28],
        ['Gluttonous Pouch', '/items/gluttonous_pouch', 0, 3, 28],
        ['Guzzling Pouch', '/items/guzzling_pouch', 0, 3, 28],
    ])(
        '%s limits planned recommendations to its drink-slot capacity',
        (_name, pouchHrid, enhancementLevel, slots, combos) => {
            const plannedEquipment = new Map([['/item_locations/pouch', { itemHrid: pouchHrid, enhancementLevel }]]);

            const result = findOptimalTeas('cheesesmithing', 'xp', null, null, null, null, plannedEquipment);

            expect(result.combinationsEvaluated).toBe(combos);
            expect(result.optimal.teas.length).toBeLessThanOrEqual(slots);
            expect(result.allResults.every((row) => row.teas.length <= slots)).toBe(true);
        }
    );

    test('pinned teas that exceed available slots use the existing no-valid-combination result', () => {
        const result = findOptimalTeas('cheesesmithing', 'xp', null, null, {
            pinned: new Set([cheeseTea, efficiencyTea]),
            banned: new Set(),
        });

        expect(result.error).toBeUndefined();
        expect(result.optimal).toBeNull();
        expect(result.allResults).toEqual([]);
    });
});

describe('calculateSkillPerformance — gathering Processing', () => {
    test('prices Milk-to-Cheese conversions after efficiency repeats, odd stacks included', () => {
        state.gameData = {
            itemDetailMap: {
                '/items/milk': { name: 'Milk' },
                '/items/cheese': { name: 'Cheese' },
                '/items/processing_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/processing', flatBoost: 1 }] },
                },
                '/items/efficiency_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 1 }] },
                },
                '/items/medium_pouch': {
                    equipmentDetail: { combatStats: { foodSlots: 1, drinkSlots: 1 } },
                },
            },
            actionDetailMap: {
                '/actions/milking/cow': {
                    type: '/action_types/milking',
                    baseTimeCost: 10e9,
                    levelRequirement: { level: 1 },
                    dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 3 }],
                },
                '/actions/cheesesmithing/cheese': {
                    type: '/action_types/cheesesmithing',
                    inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                },
            },
        };
        prices.byHrid = {
            '/items/milk': 100,
            '/items/cheese': 250,
            '/items/processing_tea': 0,
            '/items/efficiency_tea': 0,
        };

        const twoDrinkSlots = new Map([['/item_locations/pouch', { itemHrid: '/items/medium_pouch' }]]);
        const result = calculateSkillPerformance(
            'milking',
            twoDrinkSlots,
            ['/items/processing_tea', '/items/efficiency_tea'],
            1
        );

        // 360 completions/hour, each with two 1–3 Milk rolls: 4 raw Milk and
        // 2 Cheese on average (an odd Milk is a Cheese half the time). Cheese replaces two Milk each.
        const expectedGold = (360 * 4 * 100 + 360 * 2 * 50) * (1 - MARKET_TAX);
        expect(result.goldPerHour).toBeCloseTo(expectedGold, 6);

        const recommendation = findOptimalTeas(
            'milking',
            'gold',
            null,
            null,
            { pinned: new Set(['/items/processing_tea', '/items/efficiency_tea']), banned: new Set() },
            null,
            twoDrinkSlots,
            null,
            1
        );
        expect(recommendation.optimal.avgScore).toBeCloseTo(expectedGold, 6);
    });
});

describe('gathering quantity from gear and seals', () => {
    function milkingWith(extraItems = {}) {
        state.gameData = {
            itemDetailMap: {
                '/items/milk': { name: 'Milk' },
                '/items/gathering_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/gathering', flatBoost: 0.15 }] },
                },
                '/items/efficiency_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
                },
                ...extraItems,
            },
            actionDetailMap: {
                '/actions/milking/cow': {
                    type: '/action_types/milking',
                    baseTimeCost: 10e9,
                    levelRequirement: { level: 1 },
                    dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 }],
                },
            },
        };
        prices.byHrid = { '/items/milk': 100, '/items/gathering_tea': 0, '/items/efficiency_tea': 0 };
    }

    const onlyGatheringTea = {
        pinned: new Set(['/items/gathering_tea']),
        banned: new Set(['/items/efficiency_tea', '/items/wisdom_tea', '/items/processing_tea']),
    };

    test('the tea search counts the gathering quantity the gear already gives', () => {
        milkingWith({
            '/items/collectors_boots': {
                name: "Collector's Boots",
                equipmentDetail: { noncombatStats: { gatheringQuantity: 0.2 } },
            },
        });
        // Keyed by item location, as the game's characterEquipment map is
        const gear = new Map([['/item_locations/feet', { itemHrid: '/items/collectors_boots', enhancementLevel: 0 }]]);

        const withGear = findOptimalTeas('milking', 'gold', null, null, onlyGatheringTea, null, gear, null, 1);
        const perform = calculateSkillPerformance('milking', gear, ['/items/gathering_tea'], 1);

        // 360 actions/hr × 1 Milk × (1 + 0.15 tea + 0.2 boots) × 100, after tax
        const expected = 360 * 1.35 * 100 * (1 - MARKET_TAX);
        expect(perform.goldPerHour).toBeCloseTo(expected, 6);
        // Same gear, same tea: the recommendation and the "current" figure must agree
        expect(withGear.optimal.avgScore).toBeCloseTo(expected, 6);
    });

    test('a Seal of Gathering counts in every tea-optimizer gold figure', () => {
        milkingWith();
        state.personalBuffs['/action_types/milking|/buff_types/gathering'] = 0.1;

        const result = findOptimalTeas('milking', 'gold', null, null, onlyGatheringTea, null, new Map(), null, 1);
        const perform = calculateSkillPerformance('milking', new Map(), ['/items/gathering_tea'], 1);

        const expected = 360 * 1.25 * 100 * (1 - MARKET_TAX);
        expect(result.optimal.avgScore).toBeCloseTo(expected, 6);
        expect(perform.goldPerHour).toBeCloseTo(expected, 6);
    });
});

describe('getTeaBuffDescription', () => {
    test('returns empty string without game data or unknown tea', () => {
        state.gameData = null;
        expect(getTeaBuffDescription('/items/efficiency_tea')).toBe('');

        state.gameData = { itemDetailMap: {} };
        expect(getTeaBuffDescription('/items/unknown')).toBe('');
    });

    test('formats an efficiency buff as a percentage with no DC bonus shown at 0 concentration', () => {
        state.gameData = {
            itemDetailMap: {
                '/items/efficiency_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
                },
            },
        };
        expect(getTeaBuffDescription('/items/efficiency_tea', 0)).toBe('+10% eff');
    });

    test('includes the drink-concentration bonus in parentheses when present', () => {
        state.gameData = {
            itemDetailMap: {
                '/items/efficiency_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
                },
            },
        };
        const description = getTeaBuffDescription('/items/efficiency_tea', 0.12);
        expect(description).toContain('+11.2% eff');
        // dcBonus >= 1 is rounded to a whole percent by formatBuffWithDC
        expect(description).toContain('(+1%)');
    });

    test('formats a skill-level buff without a percent sign', () => {
        state.gameData = {
            itemDetailMap: {
                '/items/ultra_milking_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/milking_level', flatBoost: 8 }] },
                },
            },
        };
        expect(getTeaBuffDescription('/items/ultra_milking_tea', 0)).toBe('+8 milking');
    });

    test('describes Catalytic Tea, whose success buff arrives as a ratioBoost', () => {
        state.gameData = {
            itemDetailMap: {
                '/items/catalytic_tea': {
                    consumableDetail: {
                        buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05, flatBoost: 0 }],
                    },
                },
            },
        };
        expect(getTeaBuffDescription('/items/catalytic_tea', 0)).toBe('+5% success');
        expect(getTeaBuffDescription('/items/catalytic_tea', 0.2)).toContain('+6% success');
    });

    test('joins multiple buffs with a comma', () => {
        state.gameData = {
            itemDetailMap: {
                '/items/multi_tea': {
                    consumableDetail: {
                        buffs: [
                            { typeHrid: '/buff_types/efficiency', flatBoost: 0.1 },
                            { typeHrid: '/buff_types/wisdom', flatBoost: 0.12 },
                        ],
                    },
                },
            },
        };
        const description = getTeaBuffDescription('/items/multi_tea', 0);
        expect(description).toBe('+10% eff, +12% XP');
    });
});

describe('actionHasUnpricedMaterials', () => {
    // calculateGatheringGoldPerHour / calculateProductionGoldPerHour treat a missing price as
    // 0 (revenue for an unpriced output, cost for an unpriced input) — the same convention the
    // live action tile uses. actionHasUnpricedMaterials is the parity piece the tile has that
    // the optimizer didn't: a signal that a gold/hour number rests on treating something as
    // free/worthless rather than on an actual quote.
    const gameData = { actionDetailMap: {} };

    test('a gathering action with every drop priced is not flagged', () => {
        prices.byHrid = { '/items/log': 10, '/items/bark': 5 };
        const action = {
            dropTable: [{ itemHrid: '/items/log' }, { itemHrid: '/items/bark' }],
        };
        expect(actionHasUnpricedMaterials(action, true, gameData)).toBe(false);
    });

    test('a gathering action with one unpriced drop is flagged', () => {
        prices.byHrid = { '/items/log': 10 }; // bark left unpriced -> getItemPrice returns null
        const action = {
            dropTable: [{ itemHrid: '/items/log' }, { itemHrid: '/items/bark' }],
        };
        expect(actionHasUnpricedMaterials(action, true, gameData)).toBe(true);
    });

    test('a production action with an unpriced input is flagged even though the output is priced', () => {
        prices.byHrid = { '/items/cheese': 100 }; // milk left unpriced
        const action = {
            inputItems: [{ itemHrid: '/items/milk', count: 1 }],
            outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
        };
        expect(actionHasUnpricedMaterials(action, false, gameData)).toBe(true);
    });

    test('a production action with an unpriced output is flagged even though inputs are priced', () => {
        prices.byHrid = { '/items/milk': 2 }; // cheese left unpriced
        const action = {
            inputItems: [{ itemHrid: '/items/milk', count: 1 }],
            outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
        };
        expect(actionHasUnpricedMaterials(action, false, gameData)).toBe(true);
    });

    test('coins never count as unpriced, on either side', () => {
        prices.byHrid = { '/items/widget': 50 };
        const action = {
            inputItems: [{ itemHrid: '/items/coin', count: 10 }],
            outputItems: [{ itemHrid: '/items/widget', count: 1 }],
        };
        expect(actionHasUnpricedMaterials(action, false, gameData)).toBe(false);
    });

    test('an unpriced upgrade item is flagged', () => {
        prices.byHrid = { '/items/milk': 2, '/items/cheese': 100 };
        const action = {
            upgradeItemHrid: '/items/rare_starter_culture', // unpriced
            inputItems: [{ itemHrid: '/items/milk', count: 1 }],
            outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
        };
        expect(actionHasUnpricedMaterials(action, false, gameData)).toBe(true);
    });

    test('a gathering drop that feeds an unpriced processing conversion is flagged', () => {
        prices.byHrid = { '/items/raw_hide': 5 }; // tanned_leather (the conversion output) left unpriced
        gameData.actionDetailMap = {
            '/actions/tailoring/tan_hide': {
                type: '/action_types/tailoring',
                inputItems: [{ itemHrid: '/items/raw_hide', count: 1 }],
                outputItems: [{ itemHrid: '/items/tanned_leather', count: 1 }],
            },
        };
        const action = { dropTable: [{ itemHrid: '/items/raw_hide' }] };
        expect(actionHasUnpricedMaterials(action, true, gameData)).toBe(true);
        gameData.actionDetailMap = {};
    });

    test('an item priced only from the value map is flagged — the case a null-price check misses', () => {
        // This is what "unpriced" means since value-filling landed. An item with
        // an empty order book still comes back with a number, from the game's
        // official value map, so `getItemPrice(...) !== null` is true for very
        // nearly everything and a check built on it never fires. `estimated` is
        // the signal market-data.js says replaced it, and it is the one that
        // matches what this flag claims: the gold/hour number rests on a guess
        // rather than on a quote somebody would actually trade at.
        prices.byHrid = { '/items/milk': 2, '/items/cheese': 100 };
        prices.estimated = new Set(['/items/cheese']);
        const action = {
            inputItems: [{ itemHrid: '/items/milk', count: 1 }],
            outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
        };
        expect(actionHasUnpricedMaterials(action, false, gameData)).toBe(true);
    });

    describe('bonus drops (the essence / rare tables the gold scorers also add)', () => {
        const bonusGameData = {
            actionDetailMap: {},
            itemDetailMap: {
                '/items/milk': { name: 'Milk' },
                '/items/cheese': { name: 'Cheese' },
                '/items/rare_gem': { name: 'Rare Gem' },
                '/items/essence': { name: 'Essence' },
            },
        };
        const withBonus = (extra) => ({
            type: '/action_types/cheesesmithing',
            inputItems: [{ itemHrid: '/items/milk', count: 1 }],
            outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            ...extra,
        });
        const gem = (dropRate) => ({ itemHrid: '/items/rare_gem', minCount: 1, maxCount: 1, dropRate });

        test('an unpriced rare drop flags an otherwise fully priced action', () => {
            prices.byHrid = { '/items/milk': 2, '/items/cheese': 100 };
            const action = withBonus({ rareDropTable: [gem(0.01)] });
            expect(actionHasUnpricedMaterials(action, false, bonusGameData)).toBe(true);
        });

        test('an unpriced essence drop flags a gathering action', () => {
            prices.byHrid = { '/items/log': 10 };
            const action = {
                type: '/action_types/woodcutting',
                dropTable: [{ itemHrid: '/items/log' }],
                essenceDropTable: [{ itemHrid: '/items/essence', minCount: 1, maxCount: 1, dropRate: 0.1 }],
            };
            bonusGameData.itemDetailMap['/items/log'] = { name: 'Log' };
            expect(actionHasUnpricedMaterials(action, true, bonusGameData)).toBe(true);
        });

        test('a fully priced action with a priced rare drop is not flagged', () => {
            prices.byHrid = { '/items/milk': 2, '/items/cheese': 100, '/items/rare_gem': 5000 };
            const action = withBonus({ rareDropTable: [gem(0.01)] });
            expect(actionHasUnpricedMaterials(action, false, bonusGameData)).toBe(false);
        });

        test('a rare drop priced only from the value map is flagged', () => {
            prices.byHrid = { '/items/milk': 2, '/items/cheese': 100, '/items/rare_gem': 5000 };
            prices.estimated = new Set(['/items/rare_gem']);
            const action = withBonus({ rareDropTable: [gem(0.01)] });
            expect(actionHasUnpricedMaterials(action, false, bonusGameData)).toBe(true);
        });

        test('a rare container valued from only some of its contents is flagged; a fully valued one is not', () => {
            prices.byHrid = { '/items/milk': 2, '/items/cheese': 100 };
            bonusGameData.itemDetailMap['/items/small_crate'] = { name: 'Small Crate', isOpenable: true };
            const crate = { itemHrid: '/items/small_crate', minCount: 1, maxCount: 1, dropRate: 0.01 };
            const action = withBonus({ rareDropTable: [crate] });
            const cached = vi.spyOn(expectedValueCalculator, 'getCachedValue').mockReturnValue(500);
            try {
                expectedValueCalculator.containerMissingCounts.set('/items/small_crate', 2);
                expect(actionHasUnpricedMaterials(action, false, bonusGameData)).toBe(true);
                expectedValueCalculator.containerMissingCounts.delete('/items/small_crate');
                expect(actionHasUnpricedMaterials(action, false, bonusGameData)).toBe(false);
            } finally {
                cached.mockRestore();
                expectedValueCalculator.containerMissingCounts.delete('/items/small_crate');
            }
        });

        test('empty bonus tables and a zero-chance unpriced drop are not flagged', () => {
            prices.byHrid = { '/items/milk': 2, '/items/cheese': 100 };
            expect(actionHasUnpricedMaterials(withBonus({}), false, bonusGameData)).toBe(false);
            expect(
                actionHasUnpricedMaterials(
                    withBonus({ rareDropTable: [gem(0)], essenceDropTable: [] }),
                    false,
                    bonusGameData
                )
            ).toBe(false);
        });
    });
});

describe('skillGoldHasUnpricedMaterials, inputs only', () => {
    const cheese = (hrid, input, output, upgrade) => [
        hrid,
        {
            hrid,
            type: '/action_types/cheesesmithing',
            levelRequirement: { level: 1 },
            inputItems: [{ itemHrid: input, count: 2 }],
            outputItems: [{ itemHrid: output, count: 1 }],
            ...(upgrade ? { upgradeItemHrid: upgrade } : {}),
        },
    ];
    const setActions = (...actions) => {
        state.gameData = { ...state.gameData, actionDetailMap: Object.fromEntries(actions) };
    };

    test('an unpriced input is an understated cost; an unpriced product alone is not', () => {
        setActions(cheese('/actions/cheesesmithing/cheese', '/items/milk', '/items/cheese'));
        prices.byHrid = { '/items/milk': 10 }; // cheese unpriced
        expect(skillGoldHasUnpricedMaterials('Cheesesmithing', 50)).toBe(true);
        expect(skillGoldHasUnpricedMaterials('Cheesesmithing', 50, null, { inputsOnly: true })).toBe(false);

        prices.byHrid = { '/items/cheese': 30 }; // milk unpriced
        expect(skillGoldHasUnpricedMaterials('Cheesesmithing', 50, null, { inputsOnly: true })).toBe(true);
    });

    test('an estimated input price, or an unpriced upgrade item, counts as unpriced; coins never do', () => {
        setActions(cheese('/actions/cheesesmithing/sword', '/items/milk', '/items/sword', '/items/old_sword'));
        prices.byHrid = { '/items/milk': 10, '/items/sword': 30 };
        expect(skillGoldHasUnpricedMaterials('Cheesesmithing', 50, null, { inputsOnly: true })).toBe(true);

        prices.byHrid = { '/items/milk': 10, '/items/sword': 30, '/items/old_sword': 5 };
        prices.estimated = new Set(['/items/milk']);
        expect(skillGoldHasUnpricedMaterials('Cheesesmithing', 50, null, { inputsOnly: true })).toBe(true);

        setActions(cheese('/actions/cheesesmithing/coin', '/items/coin', '/items/sword'));
        prices.estimated = new Set();
        expect(skillGoldHasUnpricedMaterials('Cheesesmithing', 50, null, { inputsOnly: true })).toBe(false);
    });

    test('a gathering skill has no inputs to understate', () => {
        state.gameData = {
            ...state.gameData,
            actionDetailMap: {
                '/actions/milking/cow': {
                    hrid: '/actions/milking/cow',
                    type: '/action_types/milking',
                    levelRequirement: { level: 1 },
                    dropTable: [{ itemHrid: '/items/milk' }],
                },
            },
        };
        expect(skillGoldHasUnpricedMaterials('Milking', 50)).toBe(true);
        expect(skillGoldHasUnpricedMaterials('Milking', 50, null, { inputsOnly: true })).toBe(false);
    });
});

describe('an input the shop sells for coins is bought where it is cheaper, as the action tile buys it', () => {
    const POT = '/items/cheese_pot';
    const MILK = '/items/verdant_milk';
    const OUT = '/items/verdant_pot';
    const HRID = '/actions/cheesesmithing/verdant_pot';

    beforeEach(() => {
        state.gameData = {
            ...state.gameData,
            shopItemDetailMap: {
                '/shop_items/cheese_pot': {
                    hrid: '/shop_items/cheese_pot',
                    category: '/shop_categories/general',
                    itemHrid: POT,
                    costs: [{ itemHrid: '/items/coin', count: 5000 }],
                },
            },
            actionDetailMap: {
                [HRID]: {
                    hrid: HRID,
                    type: '/action_types/cheesesmithing',
                    baseTimeCost: 36e9, // 100 an hour
                    levelRequirement: { level: 1 },
                    upgradeItemHrid: POT,
                    inputItems: [
                        { itemHrid: MILK, count: 3 },
                        { itemHrid: '/items/coin', count: 10 },
                    ],
                    outputItems: [{ itemHrid: OUT, count: 1 }],
                },
            },
        };
        prices.byHrid = { [POT]: 9000, [MILK]: 100, [OUT]: 20000 };
    });

    const goldPerHour = () =>
        calculateSkillPerformance('cheesesmithing', new Map(), [], 1, new Set([HRID])).goldPerHour;
    const sale = 20000 * (1 - MARKET_TAX);

    test('the shop price is charged when it is below the market, never when it is above', () => {
        expect(goldPerHour()).toBeCloseTo(100 * (sale - 5000 - 310), 6);
        prices.byHrid[POT] = 4000;
        expect(goldPerHour()).toBeCloseTo(100 * (sale - 4000 - 310), 6);
    });

    test('a custom price wins over the shop', () => {
        prices.custom.add(POT);
        expect(goldPerHour()).toBeCloseTo(100 * (sale - 9000 - 310), 6);
    });

    test('an input only the shop sells is priced, so it is neither free nor flagged', () => {
        delete prices.byHrid[POT];
        const action = state.gameData.actionDetailMap[HRID];
        expect(goldPerHour()).toBeCloseTo(100 * (sale - 5000 - 310), 6);
        expect(actionHasUnpricedMaterials(action, false, state.gameData)).toBe(false);
        expect(skillGoldHasUnpricedMaterials('Cheesesmithing', 50, null, { inputsOnly: true })).toBe(false);
    });
});

describe('calculateSkillPerformance — candidate gear XP', () => {
    test('uses the selected cooking charm and Wisdom Tea instead of the active setup', () => {
        const actionHrid = '/actions/cooking/blueberry_donut';
        state.gameData.itemDetailMap['/items/basic_cooking_charm'] = {
            equipmentDetail: {
                type: '/equipment_types/charm',
                levelRequirements: [{ skillHrid: '/skills/cooking', level: 25 }],
                noncombatStats: { cookingExperience: 0.02 },
            },
        };
        state.gameData.itemDetailMap['/items/expert_cooking_charm'] = {
            equipmentDetail: {
                type: '/equipment_types/charm',
                levelRequirements: [{ skillHrid: '/skills/cooking', level: 75 }],
                noncombatStats: { cookingExperience: 0.05 },
            },
        };
        state.gameData.itemDetailMap['/items/wisdom_tea'] = {
            consumableDetail: {
                usableInActionTypeMap: { '/action_types/cooking': true },
                buffs: [
                    {
                        uniqueHrid: '/buff_uniques/wisdom_tea',
                        typeHrid: '/buff_types/wisdom',
                        ratioBoost: 0,
                        ratioBoostLevelBonus: 0,
                        flatBoost: 0.12,
                        flatBoostLevelBonus: 0,
                    },
                ],
            },
        };
        state.gameData.actionDetailMap = {
            [actionHrid]: {
                hrid: actionHrid,
                function: '/action_functions/production',
                type: '/action_types/cooking',
                name: 'Blueberry Donut',
                baseTimeCost: 6750000000,
                levelRequirement: { skillHrid: '/skills/cooking', level: 10 },
                experienceGain: { skillHrid: '/skills/cooking', value: 8 },
                inputItems: [
                    { itemHrid: '/items/egg', count: 1 },
                    { itemHrid: '/items/wheat', count: 1 },
                    { itemHrid: '/items/sugar', count: 4 },
                    { itemHrid: '/items/blueberry', count: 2 },
                ],
                outputItems: [{ itemHrid: '/items/blueberry_donut', count: 1 }],
            },
        };
        state.equipment = new Map([['/item_locations/charm', { itemHrid: '/items/basic_cooking_charm' }]]);
        const candidateEquipment = new Map([['/item_locations/charm', { itemHrid: '/items/expert_cooking_charm' }]]);

        const result = calculateSkillPerformance(
            'cooking',
            candidateEquipment,
            ['/items/wisdom_tea'],
            100,
            new Set([actionHrid])
        );

        // 3600 / 6.75 seconds × 8 base XP × (1 + 12% tea) × (1 + 5% charm) × 1.9 efficiency.
        expect(result.xpPerHour).toBeCloseTo(9533.44, 6);
        expect(state.experienceContexts.at(-1)[2]).toEqual({ equipment: candidateEquipment, drinks: [] });
    });
});

describe('scoreEquipmentSetup — alchemy', () => {
    // Alchemy XP is derived from item level rather than action data, so the
    // function special-cases it with a representative item — but the special
    // case returned calculateAlchemyXpPerHour unconditionally, ignoring the
    // `goal` argument entirely. The skilling optimizer calls this with
    // goal: 'gold' to rank alchemy equipment by profit
    // (skilling-optimizer-engine.js's goldBaseline/per-candidate scoring, and
    // skilling-optimizer-ui.js's slotGoldBaseline); every one of those calls
    // was silently scored on XP/hour instead.
    beforeEach(() => {
        state.gameData.itemDetailMap['/items/scrap_trinket'] = {
            alchemyDetail: { decomposeItems: [] },
            itemLevel: 5,
        };
        state.gameData.actionDetailMap = {
            '/actions/alchemy/decompose': {
                type: '/action_types/alchemy',
                name: 'Decompose',
                levelRequirement: { level: 1 },
            },
        };
        state.skills = [{ skillHrid: '/skills/alchemy', level: 10 }];
    });

    test('a gold-goal score comes from the alchemy profit calculator, not the XP path', () => {
        const calls = [];
        alchemyCalc.decompose = (...args) => {
            calls.push(args);
            return { profitPerHour: 4321 };
        };
        const equipment = new Map([
            ['/item_locations/alchemy_tool', { itemHrid: '/items/alchemists_tool', enhancementLevel: 7 }],
        ]);
        const alchemyContext = { actionType: 'decompose', itemHrid: '/items/scrap_trinket', enhancementLevel: 0 };

        const score = scoreEquipmentSetup('alchemy', 'gold', equipment, 10, null, [], alchemyContext);

        expect(score).toBe(4321);
        expect(calls[0][4]).toEqual({
            equipment,
            drinks: [],
            skills: [{ skillHrid: '/skills/alchemy', level: 10 }],
            fixedTeaSelection: true,
        });
    });

    test('a gold-goal score without a real item basis fails closed instead of pricing a substitute', () => {
        alchemyCalc.decompose = () => ({ profitPerHour: 4321 });
        expect(scoreEquipmentSetup('alchemy', 'gold', new Map(), 10)).toBe(0);
    });

    test('an xp-goal score is unaffected by the fix', () => {
        // Not asserting an exact figure (that is calculateAlchemyXpPerHour's own
        // arithmetic to pin) — only that the xp path still runs and does not
        // accidentally get routed through the gold calculator instead.
        alchemyCalc.decompose = () => ({ profitPerHour: 4321 });

        const score = scoreEquipmentSetup('alchemy', 'xp', new Map(), 10);

        expect(score).not.toBe(4321);
        expect(score).toBeGreaterThan(0);
    });
});

describe('planned Alchemy context in tea optimization', () => {
    beforeEach(() => {
        state.skills = [{ skillHrid: '/skills/alchemy', level: 5 }];
        state.gameData.itemDetailMap['/items/moon_ore'] = {
            alchemyDetail: { isCoinifiable: true },
            itemLevel: 100,
        };
        state.gameData.itemDetailMap['/items/decompose_only'] = {
            alchemyDetail: { decomposeItems: [] },
            itemLevel: 100,
        };
        state.gameData.actionDetailMap = {
            '/actions/alchemy/coinify': {
                type: '/action_types/alchemy',
                name: 'Coinify',
                baseTimeCost: 20e9,
                levelRequirement: { level: 1 },
            },
        };
    });

    test('passes the planned level into the hypothetical Alchemy gold setup', () => {
        const levels = [];
        alchemyCalc.coinify = (...args) => {
            levels.push(args[4].skills.find((skill) => skill.skillHrid === '/skills/alchemy').level);
            return { profitPerHour: 777 };
        };
        const context = { actionType: 'coinify', itemHrid: '/items/moon_ore' };

        const result = findOptimalTeas('alchemy', 'gold', null, null, null, context, new Map(), null, 100);

        expect(result.error).toBeUndefined();
        expect(levels.length).toBeGreaterThan(0);
        expect(new Set(levels)).toEqual(new Set([100]));
    });

    describe('XP floor flags an uncertain Alchemy input or catalyst', () => {
        const context = { actionType: 'coinify', itemHrid: '/items/moon_ore' };
        const floor = () => findXpFloorChoice('alchemy', { alchemyContext: context, floorPercent: 95 });

        beforeEach(() => {
            // Output-only flags, as the calculator really reports them: clean
            alchemyCalc.coinify = () => ({ profitPerHour: 777, unpricedOutputs: [], estimatedOutputs: [] });
            prices.byHrid['/items/moon_ore'] = 100;
            prices.byHrid['/items/prime_catalyst'] = 50;
            for (const hrid of knownItems) prices.byHrid[hrid] = 10;
        });

        test('fully quoted input and catalyst are not flagged', () => {
            alchemyCalc.coinify = () => ({ profitPerHour: 777, winningCatalystHrid: '/items/prime_catalyst' });
            expect(floor().pick.unpriced).toBe(false);
        });

        test('an input priced by the official-value fallback is flagged', () => {
            prices.estimated.add('/items/moon_ore');
            expect(floor().pick.unpriced).toBe(true);
        });

        test('a catalyst priced by the official-value fallback is flagged', () => {
            alchemyCalc.coinify = () => ({ profitPerHour: 777, winningCatalystHrid: '/items/prime_catalyst' });
            prices.estimated.add('/items/prime_catalyst');
            expect(floor().pick.unpriced).toBe(true);
        });
    });

    describe('XP floor scores XP with the catalyst its gold figure used', () => {
        const context = { actionType: 'coinify', itemHrid: '/items/moon_ore' };
        const xpOf = (extra) => {
            for (const hrid of knownItems) prices.byHrid[hrid] = 10;
            return findOptimalTeas('alchemy', 'xp', null, null, null, context, new Map(), null, null, {
                collectAll: true,
                teaSetGoal: 'gold',
                ...extra,
            }).evaluatedAll;
        };

        const catalystOf = (catalyst) => () => ({
            profitPerHour: 777,
            winningCatalystHrid: '/items/prime_catalyst',
            successRateBreakdown: { catalyst },
        });

        test('a success-raising catalyst raises every candidate XP by default', () => {
            alchemyCalc.coinify = catalystOf(0);
            const plain = xpOf({});
            alchemyCalc.coinify = catalystOf(0.3);
            const boosted = xpOf({});
            expect(boosted.length).toBe(plain.length);
            for (let i = 0; i < plain.length; i++) expect(boosted[i].score).toBeGreaterThan(plain[i].score);
        });

        test('a catalyst-free gold setup leaves XP unchanged', () => {
            alchemyCalc.coinify = () => ({ profitPerHour: 777, successRateBreakdown: { catalyst: 0 } });
            const plain = xpOf({});
            alchemyCalc.coinify = () => ({ profitPerHour: 777 });
            expect(xpOf({}).map((r) => r.score)).toEqual(plain.map((r) => r.score));
        });

        test('the search XP for a combo equals calculateSkillPerformance XP for the same combo', () => {
            alchemyCalc.coinify = catalystOf(0.3);
            const empty = xpOf({ includeEmpty: true }).find((r) => r.teas.length === 0);
            const perf = calculateSkillPerformance('alchemy', new Map(), [], 5, null, { alchemyContext: context });
            expect(perf.xpPerHour).toBeGreaterThan(0);
            expect(empty.score).toBeCloseTo(perf.xpPerHour, 6);
        });

        test('the catalyst can change which combo wins the XP search', () => {
            const tea = '/items/efficiency_tea';
            const original = state.gameData.itemDetailMap[tea];
            state.gameData.itemDetailMap[tea] = {
                consumableDetail: {
                    usableInActionTypeMap: { '/action_types/alchemy': true },
                    buffs: [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.05 }],
                },
            };
            try {
                // Only the no-tea setup gets the catalyst; the tea setup is 5% faster but fails more
                alchemyCalc.coinify = (...args) => ({
                    profitPerHour: 777,
                    successRateBreakdown: { catalyst: args[4]?.drinks?.length ? 0 : 0.3 },
                });
                const all = xpOf({ includeEmpty: true });
                const best = all.reduce((a, b) => (b.score > a.score ? b : a));
                expect(best.teas).toEqual([]);
            } finally {
                state.gameData.itemDetailMap[tea] = original;
            }
        });
    });

    describe('current-setup XP carries the catalyst of its gold figure', () => {
        const context = { actionType: 'coinify', itemHrid: '/items/moon_ore' };
        // Coinify's base success is 0.7 and the item is far above level 5, so success is low
        // and a +0.3 catalyst visibly raises XP (failures give 10%)
        const withCatalyst = (catalyst) => () => ({
            profitPerHour: 777,
            successRateBreakdown: { catalyst },
        });

        test('calculateSkillPerformance XP rises with the catalyst', () => {
            alchemyCalc.coinify = withCatalyst(0);
            const plain = calculateSkillPerformance('alchemy', new Map(), [], 5, null, { alchemyContext: context });
            alchemyCalc.coinify = withCatalyst(0.3);
            const boosted = calculateSkillPerformance('alchemy', new Map(), [], 5, null, { alchemyContext: context });
            expect(plain.xpPerHour).toBeGreaterThan(0);
            expect(boosted.xpPerHour).toBeGreaterThan(plain.xpPerHour);
        });

        test('scoreEquipmentSetup XP rises with the catalyst', () => {
            alchemyCalc.coinify = withCatalyst(0);
            const plain = scoreEquipmentSetup('alchemy', 'xp', new Map(), 5, null, [], context);
            alchemyCalc.coinify = withCatalyst(0.3);
            const boosted = scoreEquipmentSetup('alchemy', 'xp', new Map(), 5, null, [], context);
            expect(plain).toBeGreaterThan(0);
            expect(boosted).toBeGreaterThan(plain);
        });
    });

    test('a speed tea in an Alchemy candidate speeds up its XP, as it speeds up its gold', () => {
        const context = { actionType: 'coinify', itemHrid: '/items/moon_ore' };
        alchemyCalc.coinify = () => ({ profitPerHour: 777 });
        for (const hrid of knownItems) prices.byHrid[hrid] = 10;
        const tea = '/items/efficiency_tea';
        const scoreWith = () => {
            const all = findOptimalTeas('alchemy', 'xp', null, null, null, context, new Map(), null, null, {
                collectAll: true,
            }).evaluatedAll;
            return all.find((r) => r.teas.length === 1 && r.teas[0] === tea)?.score;
        };
        const original = state.gameData.itemDetailMap[tea];
        try {
            state.gameData.itemDetailMap[tea] = {
                consumableDetail: { usableInActionTypeMap: { '/action_types/alchemy': true }, buffs: [] },
            };
            const plain = scoreWith();
            state.gameData.itemDetailMap[tea] = {
                consumableDetail: {
                    usableInActionTypeMap: { '/action_types/alchemy': true },
                    buffs: [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.25 }],
                },
            };
            const fast = scoreWith();
            expect(plain).toBeGreaterThan(0);
            expect(fast).toBeCloseTo(plain * 1.25, 6);
        } finally {
            state.gameData.itemDetailMap[tea] = original;
        }
    });

    test('rejects an impossible item/action pair before either scoring path', () => {
        const context = { actionType: 'coinify', itemHrid: '/items/decompose_only' };
        expect(findOptimalTeas('alchemy', 'xp', null, null, null, context).error).toMatch(/cannot|invalid/i);
        expect(scoreEquipmentSetup('alchemy', 'xp', new Map(), 100, null, [], context)).toBe(0);
        expect(
            calculateSkillPerformance('alchemy', new Map(), [], 100, null, { alchemyContext: context })
        ).toMatchObject({
            xpPerHour: 0,
            goldPerHour: 0,
        });
    });
});

describe('resolveActiveAlchemyItemContext', () => {
    test('uses the actual front action in game queue order and parses its compound item hash', () => {
        state.actions = [
            {
                actionHrid: '/actions/alchemy/coinify',
                primaryItemHash: '123::/item_locations/inventory::/items/sugar::7',
                ordinal: 5,
                partyID: 0,
                isDone: false,
            },
            {
                actionHrid: '/actions/alchemy/decompose',
                primaryItemHash: '123::/item_locations/inventory::/items/milk::3',
                ordinal: 1,
                partyID: 0,
                isDone: false,
            },
        ];

        expect(resolveActiveAlchemyItemContext()).toEqual({
            actionType: 'decompose',
            itemHrid: '/items/milk',
            enhancementLevel: 3,
        });
    });

    test('does not select queued Alchemy behind a running non-Alchemy action', () => {
        state.actions = [
            {
                actionHrid: '/actions/alchemy/coinify',
                primaryItemHash: '123::/item_locations/inventory::/items/sugar::0',
                ordinal: 2,
                partyID: 0,
                isDone: false,
            },
            { actionHrid: '/actions/cooking/cheese', ordinal: 1, partyID: 0, isDone: false },
        ];
        expect(resolveActiveAlchemyItemContext()).toBeNull();
    });
});

describe('calculateSkillPerformance — alchemy', () => {
    // Unlike scoreEquipmentSetup and findOptimalTeas, calculateSkillPerformance had
    // no alchemy special case at all — it ran alchemy actions through the same
    // generic per-action loop as every other production skill. calculateXpPerHour
    // returns 0 for alchemy by design (see its own doc comment: alchemy XP comes
    // from item level, not actionDetails.experienceGain), and
    // calculateProductionGoldPerHour never looks at buffs.alchemySuccess, so a
    // catalytic tea's entire effect on the gold figure was dropped, and the XP
    // figure always read as zero. This feeds the skilling optimizer's simulation
    // panel (skilling-optimizer-ui.js's _runSimulation) whenever Alchemy is picked.
    beforeEach(() => {
        state.gameData.itemDetailMap['/items/scrap_trinket'] = {
            alchemyDetail: { decomposeItems: [] },
            itemLevel: 5,
        };
        state.gameData.actionDetailMap = {
            '/actions/alchemy/decompose': {
                type: '/action_types/alchemy',
                name: 'Decompose',
                levelRequirement: { level: 1 },
            },
        };
    });

    test('goldPerHour comes from the alchemy profit calculator instead of always reading zero', () => {
        alchemyCalc.decompose = () => ({ profitPerHour: 555 });

        state.gameData.itemDetailMap['/items/basic_alchemy_charm'] = {
            equipmentDetail: {
                type: '/equipment_types/charm',
                levelRequirements: [{ skillHrid: '/skills/alchemy', level: 25 }],
                noncombatStats: { alchemyExperience: 0.02 },
            },
        };
        const candidateEquipment = new Map([['/item_locations/charm', { itemHrid: '/items/basic_alchemy_charm' }]]);
        const result = calculateSkillPerformance('alchemy', candidateEquipment, [], 100);

        expect(alchemyCalc.decompose).toBeTruthy();
        expect(result.goldPerHour).toBe(555);
        expect(state.experienceContexts.at(-1)[2]).toEqual({ equipment: candidateEquipment, drinks: [] });
    });

    test('the gold score passes a selected Transmute input enhancement level', () => {
        state.gameData.itemDetailMap['/items/celestial_alembic'] = {
            itemLevel: 90,
            alchemyDetail: {
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [
                    { itemHrid: '/items/celestial_alembic', dropRate: 0.88, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/philosophers_stone', dropRate: 0.12, minCount: 1, maxCount: 1 },
                ],
            },
        };
        state.gameData.actionDetailMap['/actions/alchemy/transmute'] = {
            type: '/action_types/alchemy',
            name: 'Transmute',
            baseTimeCost: 20e9,
            levelRequirement: { level: 1 },
        };
        let calculatorArgs;
        alchemyCalc.transmute = (...args) => {
            calculatorArgs = args;
            return { profitPerHour: 555 };
        };

        const result = calculateSkillPerformance('alchemy', new Map(), [], 90, null, {
            alchemyContext: { actionType: 'transmute', itemHrid: '/items/celestial_alembic', enhancementLevel: 10 },
        });

        expect(result.goldPerHour).toBe(555);
        expect(calculatorArgs[0]).toBe('/items/celestial_alembic');
        expect(calculatorArgs[5]).toBe(10);
    });

    test('an Alchemy result with unpriced outputs keeps the missing-price warning', () => {
        alchemyCalc.decompose = () => ({
            profitPerHour: 555,
            unpricedOutputs: ['/items/unlisted_essence'],
        });

        const result = calculateSkillPerformance('alchemy', new Map(), [], 10);

        expect(result.goldPerHour).toBe(555);
        expect(result.hasMissingPrices).toBe(true);
    });

    test('an Alchemy result valued from an estimated output keeps the price warning', () => {
        alchemyCalc.decompose = () => ({
            profitPerHour: 555,
            unpricedOutputs: [],
            estimatedOutputs: ['/items/cheese'],
        });

        const result = calculateSkillPerformance('alchemy', new Map(), [], 10);

        expect(result.goldPerHour).toBe(555);
        expect(result.hasMissingPrices).toBe(true);
    });

    test('an Unrefine result with an unpriced shard keeps the missing-price warning', () => {
        state.gameData.itemDetailMap['/items/refined_plate'] = {
            alchemyDetail: { unrefineDetail: { baseItemHrid: '/items/base_plate' } },
            itemLevel: 20,
        };
        state.gameData.actionDetailMap['/actions/alchemy/unrefine'] = {
            type: '/action_types/alchemy',
            name: 'Unrefine',
            baseTimeCost: 20e9,
        };
        alchemyCalc.unrefine = () => ({
            profitPerHour: 555,
            unpricedOutputs: ['/items/refinement_shard'],
        });

        const result = calculateSkillPerformance('alchemy', new Map(), [], 20, null, {
            alchemyContext: { actionType: 'unrefine', itemHrid: '/items/refined_plate', enhancementLevel: 7 },
        });

        expect(result.goldPerHour).toBe(555);
        expect(result.hasMissingPrices).toBe(true);
    });

    test('uses the running item and the planned skill level for both XP and Gold/hr', () => {
        state.skills = [{ skillHrid: '/skills/alchemy', level: 5 }];
        state.gameData.itemDetailMap['/items/moon_ore'] = { alchemyDetail: { isCoinifiable: true }, itemLevel: 100 };
        state.gameData.itemDetailMap['/items/catalytic_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05 }] },
        };
        state.gameData.actionDetailMap['/actions/alchemy/coinify'] = {
            type: '/action_types/alchemy',
            name: 'Coinify',
            baseTimeCost: 20e9,
            levelRequirement: { level: 1 },
        };
        state.actions = [
            {
                actionHrid: '/actions/alchemy/coinify',
                primaryItemHash: 'character::/item_locations/inventory::/items/moon_ore::7',
                ordinal: 1,
                partyID: 0,
                isDone: false,
            },
        ];
        let args;
        alchemyCalc.coinify = (...received) => {
            args = received;
            return { profitPerHour: 777 };
        };

        const result = calculateSkillPerformance('alchemy', new Map(), ['/items/catalytic_tea'], 10);

        expect(result.goldPerHour).toBe(777);
        expect(args[0]).toBe('/items/moon_ore');
        expect(args[1]).toBe(7);
        expect(args[4].skills.find((skill) => skill.skillHrid === '/skills/alchemy').level).toBe(10);
        expect(args[4].fixedTeaSelection).toBe(true);
        // Coinify at item level 100 and planned level 10 has a -0.81 penalty.
        // Catalytic Tea is additive: 0.7 * (1 - 0.81 + 0.05) = 0.168 success.
        const successRate = 0.7 * (1 - 0.81 + 0.05);
        const xpPerAction = successRate * 110 + (1 - successRate) * 11;
        expect(result.xpPerHour).toBeCloseTo(180 * xpPerAction, 8);
    });

    test('an Alchemy Tea in the candidate combo relieves the under-level penalty for XP, matching the boosted level efficiency already gets', () => {
        // Base level 10, +50 from Alchemy Tea puts the boosted level at 60 — still under the
        // item's level 100, so the level-efficiency term (which floors at the requirement) stays
        // 0 and actionsPerHour is unaffected: this isolates the penalty term from the efficiency
        // term the pre-fix code already handled.
        state.skills = [{ skillHrid: '/skills/alchemy', level: 10 }];
        state.gameData.itemDetailMap['/items/moon_ore'] = { alchemyDetail: { isCoinifiable: true }, itemLevel: 100 };
        state.gameData.itemDetailMap['/items/alchemy_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/alchemy_level', flatBoost: 50 }] },
        };
        state.gameData.actionDetailMap['/actions/alchemy/coinify'] = {
            type: '/action_types/alchemy',
            name: 'Coinify',
            baseTimeCost: 20e9,
            levelRequirement: { level: 1 },
        };
        state.actions = [
            {
                actionHrid: '/actions/alchemy/coinify',
                primaryItemHash: 'character::/item_locations/inventory::/items/moon_ore::7',
                ordinal: 1,
                partyID: 0,
                isDone: false,
            },
        ];
        alchemyCalc.coinify = () => ({ profitPerHour: 777 });

        const result = calculateSkillPerformance('alchemy', new Map(), ['/items/alchemy_tea'], 10);

        // Boosted level 60 vs item level 100: -0.36 penalty, not the unboosted -0.81.
        const successRate = 0.7 * (1 - 0.36);
        const xpPerAction = successRate * 110 + (1 - successRate) * 11;
        expect(result.xpPerHour).toBeCloseTo(180 * xpPerAction, 8);
    });

    test('an Alchemy Tea in the candidate combo relieves the under-level penalty for XP, matching the boosted level efficiency already gets', () => {
        // Base level 10, +50 from Alchemy Tea puts the boosted level at 60 — still under the
        // item's level 100, so the level-efficiency term (which floors at the requirement) stays
        // 0 and actionsPerHour is unaffected: this isolates the penalty term from the efficiency
        // term the pre-fix code already handled.
        state.skills = [{ skillHrid: '/skills/alchemy', level: 10 }];
        state.gameData.itemDetailMap['/items/moon_ore'] = { alchemyDetail: { isCoinifiable: true }, itemLevel: 100 };
        state.gameData.itemDetailMap['/items/alchemy_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/alchemy_level', flatBoost: 50 }] },
        };
        state.gameData.actionDetailMap['/actions/alchemy/coinify'] = {
            type: '/action_types/alchemy',
            name: 'Coinify',
            baseTimeCost: 20e9,
            levelRequirement: { level: 1 },
        };
        state.actions = [
            {
                actionHrid: '/actions/alchemy/coinify',
                primaryItemHash: 'character::/item_locations/inventory::/items/moon_ore::7',
                ordinal: 1,
                partyID: 0,
                isDone: false,
            },
        ];
        alchemyCalc.coinify = () => ({ profitPerHour: 777 });

        const result = calculateSkillPerformance('alchemy', new Map(), ['/items/alchemy_tea'], 10);

        // Boosted level 60 vs item level 100: -0.36 penalty, not the unboosted -0.81.
        const successRate = 0.7 * (1 - 0.36);
        const xpPerAction = successRate * 110 + (1 - successRate) * 11;
        expect(result.xpPerHour).toBeCloseTo(180 * xpPerAction, 8);
    });

    test('a transmute table at a 0% success rate earns no XP, not the 10% failure award', () => {
        state.gameData.itemDetailMap['/items/dud'] = {
            itemLevel: 20,
            alchemyDetail: {
                transmuteSuccessRate: 0,
                transmuteDropTable: [{ itemHrid: '/items/cheese', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        };
        state.gameData.actionDetailMap['/actions/alchemy/transmute'] = {
            type: '/action_types/alchemy',
            name: 'Transmute',
            baseTimeCost: 20e9,
            levelRequirement: { level: 1 },
        };
        alchemyCalc.transmute = () => null;

        const result = calculateSkillPerformance('alchemy', new Map(), [], 20, null, {
            alchemyContext: { actionType: 'transmute', itemHrid: '/items/dud', enhancementLevel: 0 },
        });

        expect(result.xpPerHour).toBe(0);
    });

    test('a level-less input (a Labyrinth scroll) earns level-0 XP rather than none', () => {
        state.gameData.itemDetailMap['/items/seal_of_gathering'] = {
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/labyrinth_token', count: 5 }] },
        };
        state.gameData.actionDetailMap['/actions/alchemy/decompose'].baseTimeCost = 20e9;
        alchemyCalc.decompose = () => ({ profitPerHour: 1 });

        const result = calculateSkillPerformance('alchemy', new Map(), [], 20, null, {
            alchemyContext: { actionType: 'decompose', itemHrid: '/items/seal_of_gathering', enhancementLevel: 0 },
        });

        // 180 actions/hr at 20 s, +20% level efficiency (level 20 over level 0); decompose at
        // level 0 is 14 XP, 60% success, 10% on failure
        expect(result.xpPerHour).toBeCloseTo(180 * 1.2 * (0.6 * 14 + 0.4 * 1.4), 6);
    });

    test('an explicit item selection overrides a different running Alchemy action', () => {
        state.gameData.itemDetailMap['/items/refined_plate'] = {
            alchemyDetail: { unrefineDetail: { baseItemHrid: '/items/base_plate' } },
            itemLevel: 20,
        };
        state.gameData.actionDetailMap['/actions/alchemy/unrefine'] = {
            type: '/action_types/alchemy',
            name: 'Unrefine',
            baseTimeCost: 20e9,
        };
        state.actions = [
            {
                actionHrid: '/actions/alchemy/decompose',
                primaryItemHash: 'character::/item_locations/inventory::/items/scrap_trinket::0',
                ordinal: 1,
                partyID: 0,
                isDone: false,
            },
        ];
        let args;
        alchemyCalc.unrefine = (...received) => {
            args = received;
            return { profitPerHour: 246 };
        };

        const result = calculateSkillPerformance('alchemy', new Map(), [], 20, null, {
            alchemyContext: { actionType: 'unrefine', itemHrid: '/items/refined_plate', enhancementLevel: 10 },
        });

        expect(result.goldPerHour).toBe(246);
        expect(args.slice(0, 2)).toEqual(['/items/refined_plate', 10]);
    });
});

describe('an unpriced tea is flagged rather than charged as free', () => {
    // calculateTeaCostPerHour billed a tea with no real book price at
    // `getItemPrice(...) || 0` — i.e. free — with no signal that the number
    // rests on a guess, unlike an unpriced action material
    // (actionHasUnpricedMaterials), which the surrounding gold figure is
    // already careful to flag. A combo that only clears a profit because its
    // tea reads as free could win the ranking with no indication of that.
    beforeEach(() => {
        state.gameData.itemDetailMap['/items/unpriced_tea'] = {};
        state.gameData.actionDetailMap = {
            '/actions/cheesesmithing/make_cheese': {
                type: '/action_types/cheesesmithing',
                name: 'Make Cheese',
                levelRequirement: { level: 1 },
                inputItems: [{ itemHrid: '/items/cheap_input', count: 1 }],
                outputItems: [{ itemHrid: '/items/pricey_output', count: 1 }],
            },
        };
        // The tea itself is deliberately left out of prices.byHrid — getItemPriceInfo
        // reports it as null, matching "nobody has ever listed this"
        prices.byHrid = { '/items/cheap_input': 1, '/items/pricey_output': 1000 };
    });

    test('calculateSkillPerformance flags a profitable action whose tea cost is unpriced', () => {
        const result = calculateSkillPerformance('cheesesmithing', new Map(), ['/items/unpriced_tea'], 10);

        expect(result.goldPerHour).toBeGreaterThan(0); // the action is genuinely profitable either way
        expect(result.hasMissingPrices).toBe(true);
    });

    test('a fully priced tea does not raise the flag', () => {
        prices.byHrid['/items/unpriced_tea'] = 5;

        const result = calculateSkillPerformance('cheesesmithing', new Map(), ['/items/unpriced_tea'], 10);

        expect(result.hasMissingPrices).toBe(false);
    });
});

describe('findOptimalTeas — gold ranking picks the best average, not the best sum', () => {
    // Every caller headlines avgScore, not totalScore (tea-recommendation.js,
    // skilling-optimizer-ui.js), but "optimal" used to mean whichever combo
    // scored the highest totalScore. For the gold goal the two are not
    // proportional: avgScore's divisor is profitableCount, which differs
    // combo to combo, so a combo that makes many actions barely profitable
    // can out-sum (and so get picked as "optimal") a combo with a single,
    // far more profitable action — and the UI then headlines *that worse
    // combo's own* (much lower) avgScore as the best figure available, while
    // a combo with a genuinely higher average sat un-picked in the same
    // results list.
    //
    // "richer" is always profitable and unaffected by either tea (no
    // inputs). Five "filler" actions are unprofitable at baseline and turn
    // only barely profitable once artisan tea halves their input cost. The
    // artisan-alone combo racks up a bigger sum (richer + five slim
    // margins) than the efficiency-alone combo (richer alone, scaled up a
    // little) — but its average is dragged down by the five slim fillers,
    // well below efficiency-alone's clean, single-action average.
    beforeEach(() => {
        const itemDetailMap = {
            '/items/efficiency_tea': {
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
            },
            '/items/artisan_tea': {
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.5 }] },
            },
            '/items/filler_input': {},
            '/items/filler_output': {},
            '/items/richer_output': {},
        };
        const actionDetailMap = {
            '/actions/cheesesmithing/richer': {
                type: '/action_types/cheesesmithing',
                name: 'Richer',
                levelRequirement: { level: 1 },
                outputItems: [{ itemHrid: '/items/richer_output', count: 1 }],
            },
        };
        // Five actions that only clear a profit once artisan tea's 50% input
        // reduction applies: baseline profit is 450 - 800 = -350/action;
        // with artisan it is 450 - 400 = 50/action, enough to survive the
        // market tax on the full 450 of output revenue
        for (let i = 0; i < 5; i++) {
            actionDetailMap[`/actions/cheesesmithing/filler_${i}`] = {
                type: '/action_types/cheesesmithing',
                name: `Filler ${i}`,
                levelRequirement: { level: 1 },
                inputItems: [{ itemHrid: '/items/filler_input', count: 10 }],
                outputItems: [{ itemHrid: '/items/filler_output', count: 1 }],
            };
        }
        state.gameData.itemDetailMap = itemDetailMap;
        state.gameData.actionDetailMap = actionDetailMap;
        prices.byHrid = {
            '/items/filler_input': 80,
            '/items/filler_output': 450,
            '/items/richer_output': 300,
        };
        state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 1 }];
    });

    test('optimal is the combo with the best avgScore among everything evaluated', () => {
        const result = findOptimalTeas('cheesesmithing', 'gold', null, null, null, null, new Map());

        expect(result.error).toBeUndefined();
        const bestAvg = Math.max(...result.allResults.map((r) => r.avgScore));
        expect(result.optimal.avgScore).toBeCloseTo(bestAvg, 6);
    });
});

describe('getSkillActionsForDisplay — game order', () => {
    // The picker used to sort by level then name, which reorders actions that share a level
    // requirement against the order the game itself lists them in (Foraging's level-1 actions
    // are the visible case). The game's sortIndex is the authority.
    beforeEach(() => {
        state.gameData.actionDetailMap = {
            '/actions/foraging/egg': {
                type: '/action_types/foraging',
                name: 'Egg',
                levelRequirement: { level: 1 },
                sortIndex: 3,
            },
            '/actions/foraging/apple': {
                type: '/action_types/foraging',
                name: 'Apple',
                levelRequirement: { level: 1 },
                sortIndex: 1,
            },
            '/actions/foraging/blueberry': {
                type: '/action_types/foraging',
                name: 'Blueberry',
                levelRequirement: { level: 20 },
                sortIndex: 2,
            },
            '/actions/milking/cow': {
                type: '/action_types/milking',
                name: 'Cow',
                levelRequirement: { level: 1 },
                sortIndex: 1,
            },
        };
    });

    test('orders by sortIndex, not by level then name', () => {
        const actions = getSkillActionsForDisplay('Foraging', 30);
        expect(actions.map((a) => a.name)).toEqual(['Apple', 'Blueberry', 'Egg']);
    });

    test('an action with no sortIndex sorts first, ties broken by name', () => {
        state.gameData.actionDetailMap['/actions/foraging/zucchini'] = {
            type: '/action_types/foraging',
            name: 'Zucchini',
            levelRequirement: { level: 1 },
        };
        state.gameData.actionDetailMap['/actions/foraging/acorn'] = {
            type: '/action_types/foraging',
            name: 'Acorn',
            levelRequirement: { level: 1 },
        };
        const actions = getSkillActionsForDisplay('Foraging', 30);
        expect(actions.slice(0, 2).map((a) => a.name)).toEqual(['Acorn', 'Zucchini']);
    });

    test('still reports availability against the player level', () => {
        const actions = getSkillActionsForDisplay('Foraging', 5);
        expect(actions.find((a) => a.name === 'Blueberry')).toMatchObject({ requiredLevel: 20, available: false });
        expect(actions.find((a) => a.name === 'Apple')).toMatchObject({ requiredLevel: 1, available: true });
    });
});

describe('calculateSkillPerformance — the house override', () => {
    // The panel that ranks house rooms has to ask "what would this skill earn with
    // the Dairy Barn a level higher", and the scorer could only ever read the rooms
    // the character already owns. The option below is that seam; these tests pin
    // both halves of its contract — that it moves the figure, and that a caller who
    // does not pass it gets exactly what it always got.
    const DAIRY_BARN = '/house_rooms/dairy_barn';

    /**
     * The efficiency buff a skilling room grants, as the game ships it.
     * @param {string} actionType - The action type it covers
     * @returns {Object} A houseRoomDetailMap entry
     */
    const roomDetail = (actionType) => ({
        usableInActionTypeMap: { [actionType]: true },
        actionBuffs: [
            {
                typeHrid: '/buff_types/efficiency',
                usableInActionTypeMap: { [actionType]: true },
                flatBoost: 0.015,
                flatBoostLevelBonus: 0.015,
            },
        ],
    });

    beforeEach(() => {
        state.gameData.houseRoomDetailMap = { [DAIRY_BARN]: roomDetail('/action_types/milking') };
        state.gameData.actionDetailMap = {
            '/actions/milking/cow': {
                type: '/action_types/milking',
                name: 'Cow',
                levelRequirement: { level: 1 },
                baseTimeCost: 10e9,
                experienceGain: { skillHrid: '/skills/milking', value: 100 },
                dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        };
        state.gameData.itemDetailMap['/items/milk'] = {};
        state.skills = [{ skillHrid: '/skills/milking', level: 50 }];
        prices.byHrid = { '/items/milk': 500 };
        state.houseRooms = new Map([[DAIRY_BARN, { houseRoomHrid: DAIRY_BARN, level: 4 }]]);
    });

    test('passing the levels the character already has changes nothing', () => {
        const live = calculateSkillPerformance('milking', new Map(), [], 50);
        const pinned = calculateSkillPerformance('milking', new Map(), [], 50, null, {
            houseRoomLevels: { [DAIRY_BARN]: 4 },
        });

        // The default path's shorthand (level × 1.5) and the buff model agree for an
        // ordinary skilling room, which is what makes a baseline scored either way
        // comparable with an upgrade scored by the model.
        expect(pinned.xpPerHour).toBeCloseTo(live.xpPerHour, 6);
        expect(pinned.goldPerHour).toBeCloseTo(live.goldPerHour, 6);
    });

    test('one more room level raises both figures', () => {
        const before = calculateSkillPerformance('milking', new Map(), [], 50, null, {
            houseRoomLevels: { [DAIRY_BARN]: 4 },
        });
        const after = calculateSkillPerformance('milking', new Map(), [], 50, null, {
            houseRoomLevels: { [DAIRY_BARN]: 5 },
        });

        expect(after.xpPerHour).toBeGreaterThan(before.xpPerHour);
        expect(after.goldPerHour).toBeGreaterThan(before.goldPerHour);
    });

    test('the default path is untouched by an override taken beside it', () => {
        const first = calculateSkillPerformance('milking', new Map(), [], 50);
        calculateSkillPerformance('milking', new Map(), [], 50, null, { houseRoomLevels: { [DAIRY_BARN]: 8 } });
        const second = calculateSkillPerformance('milking', new Map(), [], 50);

        expect(second).toEqual(first);
    });

    test('a room the character does not own at all scores as the level it would be', () => {
        state.houseRooms = new Map();
        const none = calculateSkillPerformance('milking', new Map(), [], 50, null, { houseRoomLevels: {} });
        const one = calculateSkillPerformance('milking', new Map(), [], 50, null, {
            houseRoomLevels: { [DAIRY_BARN]: 1 },
        });

        expect(one.xpPerHour).toBeGreaterThan(none.xpPerHour);
    });
});

describe('calculateSkillPerformance — seal and guild buffs', () => {
    // The action panel (getActionEfficiencyContext) counts personal (seal) and guild
    // efficiency and action speed; the optimizer scored the same action without them.
    beforeEach(() => {
        state.gameData.itemDetailMap['/items/egg'] = {};
        state.gameData.itemDetailMap['/items/omelet'] = {};
        state.gameData.actionDetailMap = {
            '/actions/cooking/omelet': {
                type: '/action_types/cooking',
                name: 'Omelet',
                levelRequirement: { level: 1 },
                baseTimeCost: 10e9,
                experienceGain: { skillHrid: '/skills/cooking', value: 10 },
                inputItems: [{ itemHrid: '/items/egg', count: 1 }],
                outputItems: [{ itemHrid: '/items/omelet', count: 1 }],
            },
        };
        state.skills = [{ skillHrid: '/skills/cooking', level: 1 }];
        prices.byHrid = { '/items/egg': 100, '/items/omelet': 300 };
    });

    test('a production score counts seal efficiency and guild action speed', () => {
        state.personalBuffs['/action_types/cooking|/buff_types/efficiency'] = 0.1;
        state.characterData = {
            guildActionTypeBuffsMap: {
                '/action_types/cooking': [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.25 }],
            },
        };

        const result = calculateSkillPerformance('cooking', new Map(), [], 1);

        // 10s / 1.25 = 8s → 450 actions/h, × 1.1 efficiency = 495 completions/h
        const expected = 495 * 300 * (1 - MARKET_TAX) - 495 * 100;
        expect(result.goldPerHour).toBeCloseTo(expected, 6);
        expect(result.xpPerHour).toBeCloseTo(495 * 10, 6);
    });
});

describe('Artisan Tea can block the very action it is being scored on', () => {
    // Level 65 clears the action's bare requirement (60) by 5 — but Artisan
    // Tea's Action Level buff (+6 here) raises the requirement, not the
    // level, and 65 < 60 + 6. Both functions used to score this action as
    // though it could run.
    beforeEach(() => {
        state.gameData = {
            itemDetailMap: {
                '/items/artisan_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/action_level', flatBoost: 6 }] },
                },
                '/items/verdant_output': {},
            },
            actionDetailMap: {
                '/actions/cheesesmithing/verdant': {
                    type: '/action_types/cheesesmithing',
                    name: 'Verdant',
                    baseTimeCost: 10e9,
                    levelRequirement: { level: 60 },
                    outputItems: [{ itemHrid: '/items/verdant_output', count: 1 }],
                },
            },
        };
        prices.byHrid = { '/items/verdant_output': 1000, '/items/artisan_tea': 0 };
        state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 65 }];
    });

    test('calculateSkillPerformance scores 0 gold for an action the current tea blocks', () => {
        const result = calculateSkillPerformance('cheesesmithing', new Map(), ['/items/artisan_tea'], 65);
        expect(result.goldPerHour).toBe(0);
    });

    test('calculateSkillPerformance reports how many actions the current tea blocks, and averages XP over all', () => {
        state.gameData.actionDetailMap['/actions/cheesesmithing/easy'] = {
            type: '/action_types/cheesesmithing',
            name: 'Easy',
            baseTimeCost: 10e9,
            levelRequirement: { level: 1 },
            experienceGain: { value: 10, skillHrid: '/skills/cheesesmithing' },
            outputItems: [{ itemHrid: '/items/verdant_output', count: 1 }],
        };
        state.gameData.actionDetailMap['/actions/cheesesmithing/verdant'].experienceGain = {
            value: 10,
            skillHrid: '/skills/cheesesmithing',
        };
        const free = calculateSkillPerformance('cheesesmithing', new Map(), [], 65);
        const blocked = calculateSkillPerformance('cheesesmithing', new Map(), ['/items/artisan_tea'], 65);

        expect(free.blockedActionCount).toBe(0);
        expect(blocked.blockedActionCount).toBe(1);
        expect(blocked.actionsOffered).toBe(2);
        expect(blocked.xpPerHour).toBeGreaterThan(0);
        expect(blocked.xpPerHour).toBeLessThan(free.xpPerHour);
    });

    test('findOptimalTeas does not credit a combo with gold from an action it would block', () => {
        const result = findOptimalTeas(
            'cheesesmithing',
            'gold',
            null,
            null,
            { pinned: new Set(['/items/artisan_tea']), banned: new Set() },
            null,
            new Map(),
            null,
            65
        );

        expect(result.error).toBeUndefined();
        expect(result.optimal.actionScores).toEqual([{ action: 'Verdant', score: 0, hasMissingPrices: false }]);
        expect(result.optimal.profitableCount).toBe(0);
    });
});

describe('processing conversion lookup and drop pricing across a tea search', () => {
    function crowdedWorld() {
        const actionDetailMap = {};
        for (let i = 0; i < 400; i++) {
            actionDetailMap[`/actions/crafting/filler_${i}`] = {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: `/items/filler_${i}`, count: 1 }],
                outputItems: [{ itemHrid: `/items/filler_out_${i}`, count: 1 }],
            };
        }
        // An earlier action of a type Processing does not run; then two recipes for the same raw item,
        // the first of which must win (as the old first-match scan returned it)
        actionDetailMap['/actions/alchemy/not_processing'] = {
            type: '/action_types/alchemy',
            inputItems: [{ itemHrid: '/items/milk', count: 1 }],
            outputItems: [{ itemHrid: '/items/wrong_a', count: 1 }],
        };
        actionDetailMap['/actions/cheesesmithing/cheese'] = {
            type: '/action_types/cheesesmithing',
            inputItems: [{ itemHrid: '/items/milk', count: 2 }],
            outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
        };
        actionDetailMap['/actions/crafting/second_milk_recipe'] = {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/milk', count: 5 }],
            outputItems: [{ itemHrid: '/items/wrong_b', count: 1 }],
        };
        actionDetailMap['/actions/milking/cow'] = {
            type: '/action_types/milking',
            baseTimeCost: 10e9,
            levelRequirement: { level: 1 },
            dropTable: [
                { itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 3 },
                { itemHrid: '/items/milk', dropRate: 0.5, minCount: 2, maxCount: 2 },
            ],
        };
        state.gameData = {
            itemDetailMap: {
                '/items/milk': { name: 'Milk' },
                '/items/cheese': { name: 'Cheese' },
                '/items/processing_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/processing', flatBoost: 1 }] },
                },
                '/items/efficiency_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
                },
                '/items/gathering_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/gathering', flatBoost: 0.15 }] },
                },
                '/items/medium_pouch': { equipmentDetail: { combatStats: { foodSlots: 1, drinkSlots: 3 } } },
            },
            actionDetailMap,
        };
        prices.byHrid = {
            '/items/milk': 100,
            '/items/cheese': 250,
            '/items/wrong_a': 9999,
            '/items/wrong_b': 9999,
            '/items/processing_tea': 0,
            '/items/efficiency_tea': 0,
            '/items/gathering_tea': 0,
        };
        return actionDetailMap;
    }

    test('uses the first recipe for a raw item, scans the map a bounded number of times, and quotes each drop once', () => {
        const map = crowdedWorld();
        const pouch = new Map([['/item_locations/pouch', { itemHrid: '/items/medium_pouch' }]]);
        const teas = ['/items/processing_tea', '/items/efficiency_tea', '/items/gathering_tea'];
        const spies = [vi.spyOn(Object, 'values'), vi.spyOn(Object, 'entries')];

        const perform = calculateSkillPerformance('milking', pouch, ['/items/processing_tea'], 1);
        const recommendation = findOptimalTeas(
            'milking',
            'gold',
            null,
            null,
            { pinned: new Set(teas), banned: new Set() },
            null,
            pouch,
            null,
            1
        );
        const scans = spies.reduce((n, spy) => n + spy.mock.calls.filter((c) => c[0] === map).length, 0);
        spies.forEach((spy) => spy.mockRestore());

        // 360 completions x 3 Milk on average, all of it converted: 125 gold a Milk, less tax
        expect(perform.goldPerHour).toBeCloseTo(360 * 3 * 125 * (1 - MARKET_TAX), 6);
        expect(recommendation.optimal.avgScore).toBeCloseTo(360 * 3 * 1.1 * 1.15 * 125 * (1 - MARKET_TAX), 6);
        // one pass of each kind over the map (action list, conversion index), not one per drop per combination
        expect(scans).toBeLessThanOrEqual(4);
        // milk and cheese are quoted a handful of times across the whole search, not per combination
        expect(prices.calls['/items/milk']).toBeLessThanOrEqual(3);
        expect(prices.calls['/items/cheese'] || 0).toBeLessThanOrEqual(3);
    });
});

describe('a tea combination that depends on an unpriced item ranks after every priced one', () => {
    // Milking drops milk; a Processing tea turns it into cheese. Any item an unpriced combo would sell is flagged,
    // and the flagged combos come last whatever their (guessed) gold figure is.
    function world() {
        state.gameData = {
            itemDetailMap: {
                '/items/milk': { name: 'Milk' },
                '/items/cheese': { name: 'Cheese' },
                '/items/processing_tea': {
                    name: 'Processing Tea',
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/processing', flatBoost: 0.5 }] },
                },
                '/items/gathering_tea': {
                    name: 'Gathering Tea',
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/gathering', flatBoost: 0.15 }] },
                },
                '/items/medium_pouch': { equipmentDetail: { combatStats: { foodSlots: 1, drinkSlots: 3 } } },
            },
            actionDetailMap: {
                '/actions/cheesesmithing/cheese': {
                    type: '/action_types/cheesesmithing',
                    inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                },
                '/actions/milking/cow': {
                    type: '/action_types/milking',
                    baseTimeCost: 10e9,
                    levelRequirement: { level: 1 },
                    dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 3 }],
                },
            },
        };
        prices.byHrid = {
            '/items/milk': 100,
            '/items/cheese': 250,
            '/items/processing_tea': 1,
            '/items/gathering_tea': 1,
        };
        prices.estimated = new Set();
    }
    const pouch = new Map([['/item_locations/pouch', { itemHrid: '/items/medium_pouch' }]]);
    const run = () =>
        findOptimalTeas('milking', 'gold', null, null, null, null, pouch, null, 1, {
            collectAll: true,
            includeEmpty: true,
        });
    const usesProcessing = (row) => row.teas.includes('/items/processing_tea');

    beforeEach(() => {
        world();
    });

    test('fully priced: nothing is flagged and the best average still leads', () => {
        const result = run();
        expect(result.evaluatedAll.some(usesProcessing)).toBe(true);
        expect(result.allResults.every((row) => row.hasMissingPrices === false)).toBe(true);
        expect(result.optimal.hasMissingPrices).toBe(false);
        const avgs = result.allResults.map((row) => row.avgScore);
        expect(avgs).toEqual([...avgs].sort((a, b) => b - a));
    });

    test('a processed item with no price data flags only the combos that process, and they sort last', () => {
        // cheese is quoted at a high guess, so the processing combos would otherwise lead
        prices.estimated = new Set(['/items/cheese']);
        const result = run();
        const flagged = result.evaluatedAll.filter(usesProcessing);
        const priced = result.evaluatedAll.filter((row) => !usesProcessing(row));
        expect(flagged.length).toBeGreaterThan(0);
        expect(priced.length).toBeGreaterThan(0);
        expect(flagged.every((row) => row.unpriced)).toBe(true);
        expect(priced.every((row) => !row.unpriced)).toBe(true);
        // evaluatedAll is in rank order: every priced combo precedes every flagged one
        const lastPriced = Math.max(...priced.map((row) => result.evaluatedAll.indexOf(row)));
        const firstFlagged = Math.min(...flagged.map((row) => result.evaluatedAll.indexOf(row)));
        expect(lastPriced).toBeLessThan(firstFlagged);
        expect(result.optimal.teas.some((tea) => tea.hrid === '/items/processing_tea')).toBe(false);
        expect(result.optimal.hasMissingPrices).toBe(false);
        // each group keeps its own score order
        for (const group of [flagged, priced]) {
            const scores = group.map((row) => row.score);
            expect(scores).toEqual([...scores].sort((a, b) => b - a));
        }
    });

    test('a processed item with no listing at all is flagged too, instead of ranking Processing as a loss', () => {
        delete prices.byHrid['/items/cheese'];
        const result = run();
        for (const row of result.evaluatedAll) expect(row.unpriced).toBe(usesProcessing(row));
        expect(result.optimal.hasMissingPrices).toBe(false);
    });

    test('an unpriced raw item flags every combo and the row carries the flag', () => {
        delete prices.byHrid['/items/milk'];
        const result = run();
        expect(result.evaluatedAll.every((row) => row.unpriced)).toBe(true);
        expect(result.allResults.every((row) => row.hasMissingPrices === true)).toBe(true);
        expect(result.optimal.hasMissingPrices).toBe(true);
    });

    test('an unpriced raw item that makes the action a loss still flags the combo', () => {
        // milk priced at 0 is a quote; unpriced milk with no cheese leaves nothing sold: score 0, not profitable
        delete prices.byHrid['/items/milk'];
        delete prices.byHrid['/items/cheese'];
        const result = run();
        expect(result.evaluatedAll.every((row) => row.unpriced)).toBe(true);
    });
});

describe('Ultra Tea can unlock recipes above the base skill level', () => {
    beforeEach(() => {
        state.gameData = {
            itemDetailMap: {
                '/items/ultra_cheesesmithing_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 8 }] },
                },
                '/items/efficiency_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
                },
                '/items/cheese_sword': {},
            },
            actionDetailMap: {
                '/actions/cheesesmithing/cheese_sword': {
                    type: '/action_types/cheesesmithing',
                    name: 'Cheese Sword',
                    baseTimeCost: 10e9,
                    levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 60 },
                    experienceGain: { skillHrid: '/skills/cheesesmithing', value: 100 },
                    outputItems: [{ itemHrid: '/items/cheese_sword', count: 1 }],
                },
            },
        };
        state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 52 }];
        prices.byHrid = {
            '/items/cheese_sword': 1000,
            '/items/ultra_cheesesmithing_tea': 1,
            '/items/efficiency_tea': 1,
        };
    });
    test('search considers the unlocked recipe and does not credit a non-unlocking combo', () => {
        const result = findOptimalTeas('cheesesmithing', 'xp');
        expect(result.error).toBeUndefined();
        expect(result.optimal.teas.map((tea) => tea.hrid)).toContain('/items/ultra_cheesesmithing_tea');
        expect(result.optimal.avgScore).toBeGreaterThan(0);
        const withoutUltra = result.allResults.find((row) => !row.teas.includes('/items/ultra_cheesesmithing_tea'));
        expect(withoutUltra.avgScore).toBe(0);
    });
    test('the performance calculator agrees at the exact boosted boundary', () => {
        expect(
            calculateSkillPerformance('cheesesmithing', new Map(), ['/items/ultra_cheesesmithing_tea'], 52).xpPerHour
        ).toBeGreaterThan(0);
        expect(
            calculateSkillPerformance('cheesesmithing', new Map(), ['/items/ultra_cheesesmithing_tea'], 51).xpPerHour
        ).toBe(0);
        expect(calculateSkillPerformance('cheesesmithing', new Map(), [], 52).xpPerHour).toBe(0);
    });
    test('a banned Ultra or pinned non-unlocking tea does not make the recipe available', () => {
        const constraints = {
            pinned: new Set(['/items/efficiency_tea']),
            banned: new Set(['/items/ultra_cheesesmithing_tea']),
        };
        expect(findOptimalTeas('cheesesmithing', 'xp', null, null, constraints).error).toContain(
            'No actions available'
        );
    });
});

test('current performance and a tea search average over the same newly unlockable recipes', () => {
    state.gameData = {
        itemDetailMap: {
            '/items/ultra_cheesesmithing_tea': {
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 8 }] },
            },
            '/items/efficiency_tea': {
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
            },
        },
        actionDetailMap: Object.fromEntries(
            [1, 60].map((level) => [
                `/actions/cheesesmithing/test_${level}`,
                {
                    type: '/action_types/cheesesmithing',
                    name: `Recipe ${level}`,
                    baseTimeCost: 10e9,
                    levelRequirement: { skillHrid: '/skills/cheesesmithing', level },
                    experienceGain: { skillHrid: '/skills/cheesesmithing', value: 100 },
                },
            ])
        ),
    };
    state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 52 }];
    const current = calculateSkillPerformance('cheesesmithing', new Map(), ['/items/efficiency_tea'], 52);
    const search = findOptimalTeas('cheesesmithing', 'xp');
    const candidate = search.allResults.find((row) => row.teas.includes('/items/efficiency_tea'));
    expect(current.xpPerHour).toBeCloseTo(candidate.avgScore);
    expect(current.actionsOffered).toBe(1);
    expect(current.blockedActionCount).toBe(0);
    expect(getSkillActionsForDisplay('cheesesmithing', 52).find((row) => row.requiredLevel === 60)).toMatchObject({
        available: true,
        requiresTea: true,
    });
});

test('drink concentration with no skill tea does not dilute XP by admitting hypothetical Ultra recipes', () => {
    state.gameData = {
        itemDetailMap: {
            '/items/ultra_cheesesmithing_tea': {
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 8 }] },
            },
            '/items/pouch': {
                equipmentDetail: { combatStats: { drinkSlots: 2 }, noncombatStats: { drinkConcentration: 0.125 } },
            },
        },
        actionDetailMap: Object.fromEntries(
            [1, 61].map((level) => [
                `/actions/cheesesmithing/test_${level}`,
                {
                    type: '/action_types/cheesesmithing',
                    name: `Recipe ${level}`,
                    baseTimeCost: 10e9,
                    levelRequirement: { skillHrid: '/skills/cheesesmithing', level },
                    experienceGain: { skillHrid: '/skills/cheesesmithing', value: 100 },
                },
            ])
        ),
    };
    state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 52 }];
    const gear = new Map([['/item_locations/pouch', { itemHrid: '/items/pouch', enhancementLevel: 0 }]]);
    const bare = calculateSkillPerformance('cheesesmithing', new Map(), [], 52);
    const withPouch = calculateSkillPerformance('cheesesmithing', gear, [], 52);
    expect(withPouch.xpPerHour).toBe(bare.xpPerHour);
    expect(withPouch.actionsOffered).toBe(1);
    const search = findOptimalTeas('cheesesmithing', 'xp', null, null, null, null, gear, null, 52, {
        includeEmpty: true,
    });
    const noTea = search.allResults.find((row) => row.teas.length === 0);
    expect(noTea.avgScore).toBe(bare.xpPerHour);
});

describe('scoreEquipmentSetup — actions only a skill tea unlocks', () => {
    const cheeseAction = (level) => ({
        type: '/action_types/cheesesmithing',
        name: `Recipe ${level}`,
        baseTimeCost: 10e9,
        levelRequirement: { skillHrid: '/skills/cheesesmithing', level },
        experienceGain: { skillHrid: '/skills/cheesesmithing', value: 100 },
    });
    beforeEach(() => {
        state.gameData = {
            itemDetailMap: {
                '/items/cheesesmithing_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 5 }] },
                },
                '/items/ultra_cheesesmithing_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 8 }] },
                },
                '/items/efficiency_tea': {
                    consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
                },
            },
            actionDetailMap: {
                '/actions/cheesesmithing/cheese_boots': cheeseAction(1),
                '/actions/cheesesmithing/cheese_sword': cheeseAction(60),
            },
        };
        state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 55 }];
    });

    test('a selection made only of a tea-unlocked action still scores', () => {
        const only = new Set(['/actions/cheesesmithing/cheese_sword']);
        expect(scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, only, [])).toBeGreaterThan(0);
    });

    test('no tea buff other than the unlock level is applied', () => {
        const only = new Set(['/actions/cheesesmithing/cheese_sword']);
        const noTeaBuffs = scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, only, []);
        const withEfficiencyTea = scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, only, [
            '/items/efficiency_tea',
        ]);
        expect(withEfficiencyTea).toBe(noTeaBuffs);
    });

    test('a selection that includes a bare-level action scores exactly as it did before', () => {
        const bare = new Set(['/actions/cheesesmithing/cheese_boots']);
        const both = new Set(['/actions/cheesesmithing/cheese_boots', '/actions/cheesesmithing/cheese_sword']);
        const bareScore = scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, bare, []);
        expect(bareScore).toBeGreaterThan(0);
        // the tea-unlocked sword stays out of the average while a bare-level action is available
        expect(scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, both, [])).toBe(bareScore);
        expect(scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, null, [])).toBe(bareScore);
    });

    test('an action out of reach of every skill tea still scores 0', () => {
        state.gameData.actionDetailMap['/actions/cheesesmithing/cheese_helmet'] = cheeseAction(80);
        const far = new Set(['/actions/cheesesmithing/cheese_helmet']);
        expect(scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, far, [])).toBe(0);
    });
});

describe('scoreEquipmentSetup — Wisdom and skill experience', () => {
    const wisdomItems = {
        '/items/wisdom_necklace': {
            equipmentDetail: { type: '/equipment_types/neck', noncombatStats: { skillingExperience: 0.1 } },
        },
        '/items/artificer_cape': {
            equipmentDetail: { type: '/equipment_types/back', noncombatStats: { cheesesmithingExperience: 0.03 } },
        },
        '/items/wisdom_tea': {
            consumableDetail: {
                usableInActionTypeMap: { '/action_types/cheesesmithing': true },
                buffs: [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.12 }],
            },
        },
    };
    const gear = new Map([
        ['/item_locations/neck', { itemHrid: '/items/wisdom_necklace', enhancementLevel: 0 }],
        ['/item_locations/back', { itemHrid: '/items/artificer_cape', enhancementLevel: 0 }],
    ]);
    const only = new Set(['/actions/cheesesmithing/cheese_boots']);

    beforeEach(() => {
        state.gameData = {
            itemDetailMap: wisdomItems,
            actionDetailMap: {
                '/actions/cheesesmithing/cheese_boots': {
                    type: '/action_types/cheesesmithing',
                    name: 'Boots',
                    baseTimeCost: 10e9,
                    levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 1 },
                    experienceGain: { skillHrid: '/skills/cheesesmithing', value: 100 },
                },
            },
        };
        state.skills = [{ skillHrid: '/skills/cheesesmithing', level: 55 }];
    });

    const gainOverBareSetup = (equipment, teas) =>
        calculateSkillPerformance('cheesesmithing', equipment, teas, 55, only).xpPerHour /
        calculateSkillPerformance('cheesesmithing', new Map(), [], 55, only).xpPerHour;

    test('they multiply, so Wisdom tea is worth more than its additive share', () => {
        expect(gainOverBareSetup(gear, ['/items/wisdom_tea'])).toBeCloseTo((1 + 0.1 + 0.12) * 1.03, 9);
        expect(gainOverBareSetup(gear, [])).toBeCloseTo(1.1 * 1.03, 9);
        // The equipment-only ranking (no tea) uses the same rule
        expect(
            scoreEquipmentSetup('cheesesmithing', 'xp', gear, 55, only, []) /
                scoreEquipmentSetup('cheesesmithing', 'xp', new Map(), 55, only, [])
        ).toBeCloseTo(1.1 * 1.03, 9);
    });
});
