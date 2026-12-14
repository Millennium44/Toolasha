/**
 * Tests for the Skilling Optimizer Engine
 *
 * The engine's job is candidate selection and the enhancement-breakpoint sweep:
 * which items can go in a slot, which of them wins at each breakpoint, and when
 * the winner changes. The scoring itself lives in utils/tea-optimizer.js and is
 * mocked here — each test states, as data, what a given item/enhancement pair is
 * worth, so the sweep's choices are checkable by hand.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    initClientData: null,
    skills: [],
}));

const scoring = vi.hoisted(() => ({
    /** `${itemHrid}@${enhancementLevel}` → score, per goal */
    scores: {},
    baseline: { xp: 100, gold: 1000 },
    /** Every scoreEquipmentSetup call, for asserting what got asked */
    calls: [],
    teaResults: { xp: { teas: ['xp-tea'] }, gold: { teas: ['gold-tea'] } },
    teaCalls: [],
    goldHasMissingPrices: false,
    /** Whether the unpriced item is something consumed (an input or upgrade item) */
    goldHasUnpricedInputs: false,
    activeAlchemyContext: null,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getSkills: () => game.skills,
    },
}));

vi.mock('../../utils/tea-optimizer.js', () => ({
    findXpFloorChoice: () => ({ status: 'none' }),
    pickXpFloorChoice: () => ({ status: 'none' }),
    normalizeXpFloorPercent: (value) => value,
    scoreEquipmentSetup: (skillName, goal, equipment, playerLevel, selectedActionHrids, teaHrids, alchemyContext) => {
        scoring.calls.push({ skillName, goal, equipment, playerLevel, selectedActionHrids, teaHrids, alchemyContext });
        if (!equipment || equipment.size === 0) return scoring.baseline[goal];
        const [{ itemHrid, enhancementLevel }] = [...equipment.values()];
        return scoring.scores[goal]?.[`${itemHrid}@${enhancementLevel}`] ?? scoring.baseline[goal];
    },
    findOptimalTeas: (skillName, goal, _a, _b, _c, _d, equipment, selectedActionHrids, playerLevel) => {
        scoring.teaCalls.push({ skillName, goal, equipment, selectedActionHrids, playerLevel });
        return scoring.teaResults[goal];
    },
    getSkillActionsForDisplay: () => [],
    calculateSkillPerformance: () => ({}),
    skillGoldHasUnpricedMaterials: (_skill, _level, _selected, { inputsOnly = false } = {}) =>
        inputsOnly ? scoring.goldHasUnpricedInputs : scoring.goldHasMissingPrices,
    resolveActiveAlchemyItemContext: () => scoring.activeAlchemyContext,
    isAlchemyContextApplicable: (context, itemDetailMap) => {
        const detail = itemDetailMap?.[context?.itemHrid]?.alchemyDetail;
        return context?.actionType === 'coinify' ? detail?.isCoinifiable === true : Boolean(detail);
    },
}));

// calculateSlotUpgradeCost is the only consumer. Each entry is keyed by side so a test can
// state, as data, what each leg of a buy/sell comparison resolves to — including a leg that
// resolves to nothing at all.
//
// `entries` are quotes at an exact level. `craftCost` is what the real resolveItemPrice falls back
// to when a level has no quote: the item's production cost, which is the +0 craft whatever level
// was asked for.
const priceBook = vi.hoisted(() => ({ entries: {}, craftCost: {}, partialCraft: new Set(), calls: [] }));
const saleTax = vi.hoisted(() => ({ rate: 0 }));
const enhancementPricing = vi.hoisted(() => ({ cost: null, calls: [] }));
vi.mock('../../utils/profit-helpers.js', () => ({
    outputTaxRate: () => saleTax.rate,
    resolveItemPrice: (itemHrid, options = {}) => {
        priceBook.calls.push({ itemHrid, options });
        const { side, enhancementLevel = 0 } = options;
        const price = priceBook.entries[`${side}:${itemHrid}@${enhancementLevel}`];
        if (typeof price === 'number') return { price, missing: false, estimated: false, custom: false };
        const craft = priceBook.craftCost[itemHrid];
        if (typeof craft === 'number')
            return {
                price: craft,
                missing: false,
                estimated: true,
                custom: false,
                ...(priceBook.partialCraft.has(itemHrid) ? { partial: true } : {}),
            };
        return { price: null, missing: true, estimated: false, custom: false };
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (itemHrid, options = {}) => {
        const { side, enhancementLevel = 0 } = options;
        const price = priceBook.entries[`${side}:${itemHrid}@${enhancementLevel}`];
        return typeof price === 'number' ? price : null;
    },
}));
vi.mock('../combat-sim/direct-enhancement-cost.js', () => ({
    calculateDirectEnhancementCost: (itemHrid, startLevel, targetLevel, gameData) => {
        enhancementPricing.calls.push({ itemHrid, startLevel, targetLevel, gameData });
        return enhancementPricing.cost;
    },
}));

const {
    calculateSlotUpgradeCost,
    buildAchievableEquipment,
    getPlayerSkillLevel,
    getItemsForSlot,
    getSkillDrinkItems,
    optimizeSkill,
    SKILLING_LOCATIONS,
    SKILL_TOOL_LOCATION,
    SLOT_DISPLAY_NAMES,
} = await import('./skilling-optimizer-engine.js');

const CHEESE_TOOL = '/items/cheese_brush';
const VERDANT_TOOL = '/items/verdant_brush';
const HAT = '/items/chefs_hat';

function itemDetailMap() {
    return {
        [CHEESE_TOOL]: {
            name: 'Cheese Brush',
            // The game sets this on tradables and leaves it off untradable gear
            isTradable: true,
            itemLevel: 10,
            equipmentDetail: {
                type: '/equipment_types/cheesesmithing_tool',
                noncombatStats: { cheesesmithingSpeed: 0.1, cheesesmithingEfficiency: 0.05 },
                levelRequirements: [{ skillHrid: '/skills/cheesesmithing', level: 10 }],
            },
        },
        [VERDANT_TOOL]: {
            name: 'Verdant Brush',
            isTradable: true,
            itemLevel: 50,
            equipmentDetail: {
                type: '/equipment_types/cheesesmithing_tool',
                noncombatStats: { cheesesmithingSpeed: 0.2, skillingEfficiency: 0.05 },
                levelRequirements: [{ skillHrid: '/skills/cheesesmithing', level: 50 }],
            },
        },
        [HAT]: {
            name: "Chef's Hat",
            isTradable: true,
            itemLevel: 20,
            equipmentDetail: {
                type: '/equipment_types/head',
                noncombatStats: { cookingEfficiency: 0.06 },
                levelRequirements: [{ skillHrid: '/skills/cooking', level: 20 }],
            },
        },
        '/items/plain_shirt': {
            name: 'Plain Shirt',
            itemLevel: 5,
            // Equipment with no noncombat stats is never a candidate
            equipmentDetail: { type: '/equipment_types/body', levelRequirements: [] },
        },
        '/items/milk': { name: 'Milk', itemLevel: 1 },
        '/items/efficiency_tea': {
            name: 'Efficiency Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
        },
        '/items/cheesesmithing_tea': {
            name: 'Cheesesmithing Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 3 }] },
        },
        '/items/orange_juice': {
            name: 'Orange Juice',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/combat_drop_quantity', flatBoost: 0.1 }] },
        },
        '/items/plain_coffee': { name: 'Plain Coffee', consumableDetail: { buffs: [] } },
        '/items/coinifiable_ore': { name: 'Coinifiable Ore', itemLevel: 5, alchemyDetail: { isCoinifiable: true } },
        '/items/decompose_only': { name: 'Decompose Only', itemLevel: 5, alchemyDetail: { decomposeItems: [] } },
    };
}

beforeEach(() => {
    game.initClientData = { itemDetailMap: itemDetailMap() };
    game.skills = [
        { skillHrid: '/skills/cheesesmithing', level: 60 },
        { skillHrid: '/skills/cooking', level: 15 },
    ];
    scoring.scores = {};
    scoring.baseline = { xp: 100, gold: 1000 };
    scoring.calls = [];
    scoring.teaResults = { xp: { teas: ['xp-tea'] }, gold: { teas: ['gold-tea'] } };
    scoring.teaCalls = [];
    scoring.goldHasMissingPrices = false;
    scoring.goldHasUnpricedInputs = false;
    scoring.activeAlchemyContext = null;
    enhancementPricing.cost = null;
    enhancementPricing.calls = [];
});

describe('optimizeSkill Alchemy item basis', () => {
    const context = { actionType: 'coinify', itemHrid: '/items/coinifiable_ore', enhancementLevel: 0 };

    test('passes a manually selected real item through every baseline and equipment score', () => {
        optimizeSkill('Alchemy', 60, null, context);
        expect(scoring.calls.length).toBeGreaterThan(0);
        expect(scoring.calls.every((call) => call.alchemyContext === context)).toBe(true);
    });

    test('falls back to the action actually running when no manual item is selected', () => {
        scoring.activeAlchemyContext = context;
        const result = optimizeSkill('Alchemy', 60);
        expect(result.alchemyContext).toBe(context);
        expect(result.alchemyContextIsManual).toBe(false);
    });

    test('rejects a manual item that cannot perform the selected action before scoring', () => {
        const invalid = { actionType: 'coinify', itemHrid: '/items/decompose_only', enhancementLevel: 0 };
        expect(optimizeSkill('Alchemy', 60, null, invalid)).toBeNull();
        expect(scoring.calls).toHaveLength(0);
        expect(scoring.teaCalls).toHaveLength(0);
    });

    test('skips the Gold tea search when no Alchemy item is running or chosen', () => {
        const result = optimizeSkill('Alchemy', 60);
        expect(scoring.teaCalls.map((call) => call.goal)).toEqual(['xp']);
        expect(result.goldTeaResult).toBeNull();
    });

    test('still searches Gold teas once an Alchemy item gives it something to price', () => {
        scoring.activeAlchemyContext = context;
        optimizeSkill('Alchemy', 60);
        expect(scoring.teaCalls.map((call) => call.goal)).toEqual(['xp', 'gold']);
    });

    test('rejects an invalid running action item before displaying an automatic recommendation', () => {
        scoring.activeAlchemyContext = {
            actionType: 'coinify',
            itemHrid: '/items/decompose_only',
            enhancementLevel: 0,
        };
        expect(optimizeSkill('Alchemy', 60)).toBeNull();
        expect(scoring.calls).toHaveLength(0);
        expect(scoring.teaCalls).toHaveLength(0);
    });

    test('does not score an item action excluded by the selected Alchemy actions', () => {
        const selected = new Set(['/actions/alchemy/decompose']);
        expect(optimizeSkill('Alchemy', 60, selected, context)).toBeNull();
        expect(scoring.calls).toHaveLength(0);
        expect(scoring.teaCalls).toHaveLength(0);
    });

    test('a saved Alchemy item choice does not block optimizing another skill', () => {
        const stale = { actionType: 'coinify', itemHrid: '/items/decompose_only', enhancementLevel: 0 };
        expect(optimizeSkill('Cheesesmithing', 60, null, stale)).not.toBeNull();
    });
});

test('the tea recommendations use the same planned level as equipment scoring', () => {
    optimizeSkill('Cheesesmithing', 42);
    expect(scoring.teaCalls).toHaveLength(2);
    expect(scoring.teaCalls.every((call) => call.playerLevel === 42)).toBe(true);
});

describe('buildAchievableEquipment', () => {
    test('applies an owned +0 recommendation instead of retaining comparison gear', () => {
        const slots = { '/item_locations/hands': { progression: [{ itemHrid: '/items/plain_gloves' }] } };
        const comparison = new Map([['/item_locations/hands', { itemHrid: '/items/old_gloves', enhancementLevel: 3 }]]);
        const owned = new Map([['/items/plain_gloves', 0]]);

        expect(buildAchievableEquipment(slots, owned, comparison).get('/item_locations/hands')).toEqual({
            itemHrid: '/items/plain_gloves',
            enhancementLevel: 0,
        });
    });

    test('keeps comparison gear when a recommendation is not owned and applies real owned levels', () => {
        const slots = {
            '/item_locations/head': {
                progression: [{ itemHrid: '/items/unowned_hat' }],
            },
            '/item_locations/hands': {
                progression: [{ itemHrid: '/items/owned_gloves' }],
            },
        };
        const comparison = new Map([['/item_locations/head', { itemHrid: '/items/current_hat', enhancementLevel: 5 }]]);
        const owned = new Map([['/items/owned_gloves', 12]]);

        expect(buildAchievableEquipment(slots, owned, comparison)).toEqual(
            new Map([
                ['/item_locations/head', { itemHrid: '/items/current_hat', enhancementLevel: 5 }],
                ['/item_locations/hands', { itemHrid: '/items/owned_gloves', enhancementLevel: 12 }],
            ])
        );
    });
});

describe('getPlayerSkillLevel', () => {
    test('reads the character sheet', () => {
        expect(getPlayerSkillLevel('Cheesesmithing')).toBe(60);
        expect(getPlayerSkillLevel('cooking')).toBe(15);
    });

    test('defaults to 1 for a skill the character has never trained', () => {
        expect(getPlayerSkillLevel('Alchemy')).toBe(1);
    });
});

describe('slot metadata', () => {
    test('every skill tool location is one of the optimizable slots', () => {
        for (const location of Object.values(SKILL_TOOL_LOCATION)) {
            expect(SKILLING_LOCATIONS).toContain(location);
        }
    });

    test('every optimizable slot has a display name', () => {
        for (const location of SKILLING_LOCATIONS) {
            expect(SLOT_DISPLAY_NAMES[location]).toBeTruthy();
        }
    });
});

describe('getItemsForSlot', () => {
    test('keeps only items with a stat that matters to the skill', () => {
        const items = getItemsForSlot('/item_locations/cheesesmithing_tool', 'Cheesesmithing');

        expect(items.map((i) => i.hrid)).toEqual([VERDANT_TOOL, CHEESE_TOOL]); // itemLevel 50 before 10
        expect(items[0]).toMatchObject({ name: 'Verdant Brush', available: true, maxReq: 50, itemLevel: 50 });
    });

    test('marks items the character cannot yet equip', () => {
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 20 }];

        const items = getItemsForSlot('/item_locations/cheesesmithing_tool', 'Cheesesmithing');

        expect(items.find((i) => i.hrid === VERDANT_TOOL).available).toBe(false);
        expect(items.find((i) => i.hrid === CHEESE_TOOL).available).toBe(true);
    });

    test('availability follows the planned level of the skill, not the live one', () => {
        game.skills = [
            { skillHrid: '/skills/cheesesmithing', level: 20 },
            { skillHrid: '/skills/cooking', level: 5 },
        ];

        const planned = getItemsForSlot('/item_locations/cheesesmithing_tool', 'Cheesesmithing', 50);
        expect(planned.find((i) => i.hrid === VERDANT_TOOL).available).toBe(true);

        const plannedLower = getItemsForSlot('/item_locations/cheesesmithing_tool', 'Cheesesmithing', 5);
        expect(plannedLower.find((i) => i.hrid === CHEESE_TOOL).available).toBe(false);

        // Another skill's requirement is still read at that skill's live level
        game.initClientData.itemDetailMap['/items/cross_skill_brush'] = {
            name: 'Cross-Skill Brush',
            itemLevel: 30,
            equipmentDetail: {
                type: '/equipment_types/cheesesmithing_tool',
                noncombatStats: { cheesesmithingSpeed: 0.3 },
                levelRequirements: [{ skillHrid: '/skills/cooking', level: 30 }],
            },
        };
        const crossSkill = getItemsForSlot('/item_locations/cheesesmithing_tool', 'Cheesesmithing', 200);
        expect(crossSkill.find((i) => i.hrid === '/items/cross_skill_brush').available).toBe(false);
    });

    test('a head item that only helps cooking is invisible to cheesesmithing', () => {
        expect(getItemsForSlot('/item_locations/head', 'Cheesesmithing')).toEqual([]);
        expect(getItemsForSlot('/item_locations/head', 'Cooking').map((i) => i.hrid)).toEqual([HAT]);
    });

    test('gathering skills also care about gathering quantity', () => {
        game.initClientData.itemDetailMap['/items/gathering_necklace'] = {
            name: 'Necklace of Gathering',
            itemLevel: 30,
            equipmentDetail: {
                type: '/equipment_types/neck',
                noncombatStats: { gatheringQuantity: 0.06 },
                levelRequirements: [],
            },
        };

        expect(getItemsForSlot('/item_locations/neck', 'Milking').map((i) => i.hrid)).toEqual([
            '/items/gathering_necklace',
        ]);
        // Not a gathering skill → gatheringQuantity is not a relevant stat
        expect(getItemsForSlot('/item_locations/neck', 'Cheesesmithing')).toEqual([]);
    });

    test('returns nothing for an unknown slot or missing game data', () => {
        expect(getItemsForSlot('/item_locations/nonsense', 'Cooking')).toEqual([]);

        game.initClientData = null;
        expect(getItemsForSlot('/item_locations/head', 'Cooking')).toEqual([]);
    });
});

describe('getSkillDrinkItems', () => {
    test('keeps drinks with a skilling buff and drops the rest, sorted by name', () => {
        const drinks = getSkillDrinkItems();

        expect(drinks.map((d) => d.name)).toEqual(['Cheesesmithing Tea', 'Efficiency Tea']);
    });

    test('returns nothing without game data', () => {
        game.initClientData = null;

        expect(getSkillDrinkItems()).toEqual([]);
    });
});

describe('optimizeSkill', () => {
    test('production skills are optimized for XP, gathering skills for gold', () => {
        expect(optimizeSkill('Cheesesmithing', 60).goal).toBe('xp');
        expect(optimizeSkill('Milking', 60).goal).toBe('gold');
    });

    test('returns null without game data', () => {
        game.initClientData = null;

        expect(optimizeSkill('Cheesesmithing', 60)).toBeNull();
    });

    test('sweeps the default breakpoints and picks the best item at each one', () => {
        // Cheese Brush is the cheap early pick; Verdant Brush overtakes it from +12 up.
        scoring.scores.xp = {
            [`${CHEESE_TOOL}@7`]: 150,
            [`${CHEESE_TOOL}@10`]: 160,
            [`${CHEESE_TOOL}@12`]: 170,
            [`${VERDANT_TOOL}@7`]: 140,
            [`${VERDANT_TOOL}@10`]: 155,
            [`${VERDANT_TOOL}@12`]: 200,
        };

        const result = optimizeSkill('Cheesesmithing', 60);
        const slot = result.slots['/item_locations/cheesesmithing_tool'];

        expect(slot.name).toBe('Cheesesmithing Tool');
        expect(slot.candidateCount).toBe(2);
        expect(slot.progression.map((p) => p.breakpoint)).toEqual([7, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
        expect(slot.progression[0]).toMatchObject({ breakpoint: 7, itemHrid: CHEESE_TOOL, score: 150 });
        expect(slot.progression[1]).toMatchObject({ breakpoint: 10, itemHrid: CHEESE_TOOL, score: 160 });
        expect(slot.progression[2]).toMatchObject({ breakpoint: 12, itemHrid: VERDANT_TOOL, score: 200 });
    });

    test('flags only the breakpoints where the winning item actually changes', () => {
        scoring.scores.xp = {
            [`${CHEESE_TOOL}@7`]: 150,
            [`${CHEESE_TOOL}@10`]: 160,
            [`${VERDANT_TOOL}@12`]: 200,
            [`${VERDANT_TOOL}@13`]: 210,
        };

        const progression = optimizeSkill('Cheesesmithing', 60).slots['/item_locations/cheesesmithing_tool']
            .progression;

        expect(progression[0].isChange).toBe(true); // nothing → Cheese Brush
        expect(progression[1].isChange).toBe(false); // still Cheese Brush
        expect(progression[2].isChange).toBe(true); // → Verdant Brush
        expect(progression[3].isChange).toBe(false); // still Verdant Brush
        expect(progression[4].isChange).toBe(true); // nothing scores above baseline at +14
    });

    test('an item that never beats the empty slot is left out entirely', () => {
        scoring.scores.xp = { [`${CHEESE_TOOL}@7`]: 90 }; // baseline is 100

        const result = optimizeSkill('Cheesesmithing', 60);

        expect(result.slots['/item_locations/cheesesmithing_tool']).toBeUndefined();
        expect(result.xpBaseline).toBe(100);
        expect(result.goldBaseline).toBe(1000);
    });

    test('a tie with the baseline is not an upgrade', () => {
        scoring.scores.xp = { [`${CHEESE_TOOL}@7`]: 100 };

        expect(optimizeSkill('Cheesesmithing', 60).slots['/item_locations/cheesesmithing_tool']).toBeUndefined();
    });

    test('refined items sweep their own breakpoints and never enhance below +10', () => {
        game.initClientData.itemDetailMap['/items/brush_refined'] = {
            name: 'Refined Brush',
            itemLevel: 70,
            equipmentDetail: {
                type: '/equipment_types/cheesesmithing_tool',
                noncombatStats: { cheesesmithingEfficiency: 0.2 },
                levelRequirements: [],
            },
        };
        scoring.scores.xp = { '/items/brush_refined@10': 300 };

        const result = optimizeSkill('Cheesesmithing', 60);
        const progression = result.slots['/item_locations/cheesesmithing_tool'].progression;

        // +7 exists in the union of breakpoints, but the refined item is scored at +10 there
        const atSeven = progression.find((p) => p.breakpoint === 7);
        expect(atSeven.itemHrid).toBe('/items/brush_refined');
        expect(atSeven.score).toBe(300);

        const refinedCalls = scoring.calls.filter(
            (c) => c.equipment?.size && [...c.equipment.values()][0].itemHrid === '/items/brush_refined'
        );
        expect(refinedCalls.every((c) => [...c.equipment.values()][0].enhancementLevel >= 10)).toBe(true);
    });

    test('jewellery slots start their sweep at +5', () => {
        game.initClientData.itemDetailMap['/items/efficiency_ring'] = {
            name: 'Ring of Efficiency',
            itemLevel: 30,
            equipmentDetail: {
                type: '/equipment_types/ring',
                noncombatStats: { skillingEfficiency: 0.04 },
                levelRequirements: [],
            },
        };
        scoring.scores.xp = { '/items/efficiency_ring@5': 120 };

        const progression = optimizeSkill('Cheesesmithing', 60).slots['/item_locations/ring'].progression;

        expect(progression[0].breakpoint).toBe(5);
        expect(progression[0].itemHrid).toBe('/items/efficiency_ring');
    });

    test('scores the winner against the other goal too, so both columns are filled', () => {
        scoring.scores.xp = { [`${CHEESE_TOOL}@7`]: 150 };
        scoring.scores.gold = { [`${CHEESE_TOOL}@7`]: 2500 };

        const entry = optimizeSkill('Cheesesmithing', 60).slots['/item_locations/cheesesmithing_tool'].progression[0];

        expect(entry.score).toBe(150); // primary goal for a production skill
        expect(entry.xpScore).toBe(150);
        expect(entry.goldScore).toBe(2500);
    });

    test('breakpoints with no winner fall back to the baselines for both columns', () => {
        scoring.scores.xp = { [`${CHEESE_TOOL}@7`]: 150 };

        const progression = optimizeSkill('Cheesesmithing', 60).slots['/item_locations/cheesesmithing_tool']
            .progression;

        expect(progression[1].itemHrid).toBeNull();
        expect(progression[1].xpScore).toBe(100);
        expect(progression[1].goldScore).toBe(1000);
    });

    test('hands the tea optimizer the best gear at +20 and runs it for both goals', () => {
        scoring.scores.xp = {
            [`${CHEESE_TOOL}@7`]: 150,
            [`${VERDANT_TOOL}@20`]: 400,
        };

        const result = optimizeSkill('Cheesesmithing', 60, new Set(['/actions/cheesesmithing/cheese']));

        expect(scoring.teaCalls.map((c) => c.goal)).toEqual(['xp', 'gold']);
        const equipment = scoring.teaCalls[0].equipment;
        expect(equipment.get('/item_locations/cheesesmithing_tool')).toEqual({
            itemHrid: VERDANT_TOOL,
            enhancementLevel: 20,
        });
        expect(scoring.teaCalls[0].selectedActionHrids).toEqual(new Set(['/actions/cheesesmithing/cheese']));
        expect(result.xpTeaResult).toEqual({ teas: ['xp-tea'] });
        expect(result.goldTeaResult).toEqual({ teas: ['gold-tea'] });
    });

    test('a failed tea optimization is reported as no result rather than an error object', () => {
        scoring.teaResults = { xp: { error: 'no actions' }, gold: null };

        const result = optimizeSkill('Cheesesmithing', 60);

        expect(result.xpTeaResult).toBeNull();
        expect(result.goldTeaResult).toBeNull();
    });

    test('a gold-goal skill forwards whether the equipment ranking leans on an unpriced material', () => {
        // Gathering skills rank equipment by gold, so a material the ranking could not price
        // (treated as free rather than excluded — see actionHasUnpricedMaterials in
        // tea-optimizer.js) can make an item look like the winner when its true value is
        // unknown. The equipment-optimizer surface had no such signal at all before this,
        // unlike the tea-optimizer's own Gold/hr stat.
        scoring.goldHasMissingPrices = true;

        const result = optimizeSkill('Milking', 60);

        expect(result.goal).toBe('gold');
        expect(result.goldHasMissingPrices).toBe(true);
    });

    test('an xp-goal skill still warns: its rows show gold gains and Payback priced the same way', () => {
        // Production ranks slots by XP, but every row also shows a gold gain, Payback and the gold
        // sorts, all of which charge an unpriced input as free
        scoring.goldHasMissingPrices = true;
        scoring.goldHasUnpricedInputs = true;

        const result = optimizeSkill('Cheesesmithing', 60);

        expect(result.goal).toBe('xp');
        expect(result.goldHasMissingPrices).toBe(true);
        expect(result.goldHasUnpricedInputs).toBe(true);
    });

    test('an unpriced product alone is not reported as an understated cost', () => {
        scoring.goldHasMissingPrices = true;

        const result = optimizeSkill('Cheesesmithing', 60);

        expect(result.goldHasMissingPrices).toBe(true);
        expect(result.goldHasUnpricedInputs).toBe(false);
    });

    test('candidates are gated on the requested level, not the character sheet', () => {
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 5 }];
        scoring.scores.xp = { [`${VERDANT_TOOL}@7`]: 500 };

        // At the character's real level 5 the Verdant Brush (needs 50) is unusable...
        expect(optimizeSkill('Cheesesmithing', 5).slots['/item_locations/cheesesmithing_tool']).toBeUndefined();
        // ...but planning ahead at level 50 it becomes a candidate.
        const planned = optimizeSkill('Cheesesmithing', 50);
        expect(planned.playerLevel).toBe(50);
        expect(planned.slots['/item_locations/cheesesmithing_tool'].progression[0].itemHrid).toBe(VERDANT_TOOL);
    });
});

describe('calculateSlotUpgradeCost', () => {
    beforeEach(() => {
        priceBook.entries = {};
        priceBook.craftCost = {};
        priceBook.calls = [];
        enhancementPricing.cost = null;
        enhancementPricing.calls = [];
    });

    test('with no current item, the cost is the full buy price at the scored enhancement level', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 10, null)).toBe(750);
    });

    test('with a current item, the cost is netted against selling it', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        priceBook.entries[`sell:${CHEESE_TOOL}@3`] = 200;
        const cost = calculateSlotUpgradeCost(VERDANT_TOOL, 10, { itemHrid: CHEESE_TOOL, enhancementLevel: 3 });
        expect(cost).toBe(550);
    });

    test('the sale of the current item is credited net of the market tax, floored per unit', () => {
        saleTax.rate = 0.04;
        try {
            priceBook.entries[`buy:${VERDANT_TOOL}@0`] = 1000;
            priceBook.entries[`sell:${CHEESE_TOOL}@0`] = 1000;
            // 1000 sells for 960, so the swap is not free
            expect(calculateSlotUpgradeCost(VERDANT_TOOL, 0, { itemHrid: CHEESE_TOOL, enhancementLevel: 0 })).toBe(40);
            // 999 * 0.96 = 959.04 pays 959
            priceBook.entries[`sell:${CHEESE_TOOL}@0`] = 999;
            expect(calculateSlotUpgradeCost(VERDANT_TOOL, 0, { itemHrid: CHEESE_TOOL, enhancementLevel: 0 })).toBe(41);
        } finally {
            saleTax.rate = 0;
        }
    });

    test('both legs resolve under the player pricing mode, so neither side is priced differently', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@0`] = 750;
        priceBook.entries[`sell:${CHEESE_TOOL}@0`] = 200;
        calculateSlotUpgradeCost(VERDANT_TOOL, 0, { itemHrid: CHEESE_TOOL, enhancementLevel: 0 });
        expect(priceBook.calls.map((c) => c.options.context)).toEqual(['profit', 'profit']);
        // A hard-coded `mode` would override the player's setting on that leg only — the exact
        // one-sided-basis bug this comparison must not have.
        expect(priceBook.calls.every((c) => c.options.mode === undefined)).toBe(true);
    });

    test('a current item worth more than the upgrade floors at zero rather than paying you', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@0`] = 100;
        priceBook.entries[`sell:${CHEESE_TOOL}@0`] = 900;
        const cost = calculateSlotUpgradeCost(VERDANT_TOOL, 0, { itemHrid: CHEESE_TOOL, enhancementLevel: 0 });
        expect(cost).toBe(0);
    });

    test('a partial craft cost (an input counted as 0) is unpriced, never a cheap buy', () => {
        priceBook.craftCost[VERDANT_TOOL] = 40;
        priceBook.partialCraft.add(VERDANT_TOOL);
        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 0, null)).toBeNull();
        // Sell side of the worn piece: a lower bound is not what it fetches, so the net is unpriced too
        priceBook.partialCraft.clear();
        priceBook.entries[`buy:${VERDANT_TOOL}@0`] = 500;
        priceBook.craftCost[CHEESE_TOOL] = 10;
        priceBook.partialCraft.add(CHEESE_TOOL);
        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 0, { itemHrid: CHEESE_TOOL, enhancementLevel: 0 })).toBeNull();
        priceBook.partialCraft.clear();
    });

    test('an unpriceable upgrade is null, not free', () => {
        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 10, null)).toBeNull();
    });

    test("a cross-item enhanced upgrade falls back to the target's +0 price plus its enhancement cost", () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@0`] = 500;
        priceBook.entries[`sell:${CHEESE_TOOL}@3`] = 200;
        enhancementPricing.cost = 1000;

        const cost = calculateSlotUpgradeCost(VERDANT_TOOL, 12, {
            itemHrid: CHEESE_TOOL,
            enhancementLevel: 3,
        });

        expect(cost).toBe(1300);
        expect(enhancementPricing.calls).toEqual([
            {
                itemHrid: VERDANT_TOOL,
                startLevel: 0,
                targetLevel: 12,
                gameData: game.initClientData,
            },
        ]);
    });

    test('a craftable enhanced upgrade with no listing is not priced as its +0 craft', () => {
        // No +12 listing: the production-cost fallback would answer 500 for any level asked
        priceBook.craftCost[VERDANT_TOOL] = 500;
        enhancementPricing.cost = 1000;

        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 12, null)).toBe(1500);
    });

    test('a listing at the enhanced level is used as it stands, without an enhancement estimate', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@12`] = 4000;
        priceBook.craftCost[VERDANT_TOOL] = 500;
        enhancementPricing.cost = 1000;

        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 12, null)).toBe(4000);
        expect(enhancementPricing.calls).toEqual([]);
    });

    test('an enhanced upgrade stays unpriced when its +0 item or enhancement path is unknown', () => {
        enhancementPricing.cost = 1000;
        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 12, null)).toBeNull();

        priceBook.entries[`buy:${VERDANT_TOOL}@0`] = 500;
        enhancementPricing.cost = null;
        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 12, null)).toBeNull();
    });

    test('an untradable current item has no sale value: the full buy price, never an estimate or unpriced', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        // Even a production-cost estimate for the worn piece must not be netted
        priceBook.craftCost[CHEESE_TOOL] = 200;
        // The live shape: the game leaves the field off untradable gear rather than setting it false
        delete game.initClientData.itemDetailMap[CHEESE_TOOL].isTradable;

        const cost = calculateSlotUpgradeCost(VERDANT_TOOL, 10, { itemHrid: CHEESE_TOOL, enhancementLevel: 3 });

        expect(cost).toBe(750);
        expect(priceBook.calls.some((c) => c.options.side === 'sell')).toBe(false);
    });

    test('an untradable current item with no sell quote does not make the cost unpriced', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        game.initClientData.itemDetailMap[CHEESE_TOOL].isTradable = false;

        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 10, { itemHrid: CHEESE_TOOL, enhancementLevel: 3 })).toBe(750);
    });

    test('a current item with no detail record keeps the old netting', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        priceBook.entries['sell:/items/unknown_brush@0'] = 200;

        expect(
            calculateSlotUpgradeCost(VERDANT_TOOL, 10, { itemHrid: '/items/unknown_brush', enhancementLevel: 0 })
        ).toBe(550);
    });

    test('an explicit false is untradable too', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        game.initClientData.itemDetailMap[CHEESE_TOOL].isTradable = false;

        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 10, { itemHrid: CHEESE_TOOL, enhancementLevel: 3 })).toBe(750);
    });

    test('a tradable current item is still netted', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        priceBook.entries[`sell:${CHEESE_TOOL}@3`] = 200;
        game.initClientData.itemDetailMap[CHEESE_TOOL].isTradable = true;

        expect(calculateSlotUpgradeCost(VERDANT_TOOL, 10, { itemHrid: CHEESE_TOOL, enhancementLevel: 3 })).toBe(550);
    });

    test('an unpriceable current item makes the net cost unknown rather than the gross price', () => {
        priceBook.entries[`buy:${VERDANT_TOOL}@10`] = 750;
        const cost = calculateSlotUpgradeCost(VERDANT_TOOL, 10, { itemHrid: CHEESE_TOOL, enhancementLevel: 3 });
        expect(cost).toBeNull();
    });

    test('no item to buy is unpriceable, not free', () => {
        expect(calculateSlotUpgradeCost(null, 10, null)).toBeNull();
    });
});
