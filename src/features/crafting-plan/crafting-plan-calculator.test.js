/**
 * Tests for the Crafting Plan Calculator
 *
 * The recipe book, the market and the character's teas are mocked; the
 * recursion is not. Each test sets up a small world and pins the buy-vs-craft
 * decision, the unit cost that decision produces, and the quantities that flow
 * down to the children.
 *
 * Standing fixture (unless a test says otherwise):
 *   cowhide        — no recipe, market 10
 *   rough leather  — 3 cowhide → 1, market 50  (craft = 30, so craft wins)
 *   leather boots  — 6 rough leather → 1, market 500 (craft = 6 × 30 = 180)
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { attachTalismanBonuses } from '../../utils/talisman-bonuses.js';

const game = vi.hoisted(() => ({
    initClientData: null,
    itemDetails: {},
    blockedActions: new Set(),
    inventory: [],
    queue: [],
}));

const market = vi.hoisted(() => ({
    /** itemHrid → buy price, or absent for "no market data" */
    prices: {},
    shopCosts: {},
    /** Items whose buy price is an estimate, and those of them somebody still sells */
    estimated: new Set(),
    listed: new Set(),
}));

const buffs = vi.hoisted(() => ({
    artisanBonus: 0,
    /** Scale the bonus with the concentration it is read with, as the real parser does */
    scaleWithConcentration: false,
    equipment: null,
    actionStats: { actionTime: 10, totalEfficiency: 100 },
}));

const settings = vi.hoisted(() => ({ values: {} }));

vi.mock('../../utils/craft-start-eligibility.js', () => ({
    actionStartEligibility: (action) => ({ status: game.blockedActions.has(action) ? 'blocked' : 'available' }),
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings.values[key],
        getSettingValue: (key, fallback) => (key in settings.values ? settings.values[key] : fallback),
        onSettingsLoaded: () => {},
        onSettingChange: () => {},
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getSkills: () => [],
        getInventory: () => game.inventory,
        getCurrentActions: () => game.queue,
        getActionDetails: (hrid) => game.initClientData.actionDetailMap[hrid] ?? null,
    },
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => (hrid in market.prices ? market.prices[hrid] : null),
    isPriceEstimated: (hrid) => market.estimated.has(hrid),
    getItemPrices: (hrid) => ({
        ask: market.prices[hrid] ?? null,
        askEstimated: market.estimated.has(hrid) && !market.listed.has(hrid),
    }),
}));

vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getShopCoinCost: (hrid) => market.shopCosts[hrid] ?? 0,
}));

vi.mock('../../utils/tea-parser.js', () => ({
    parseArtisanBonus: (_drinks, _map, dc = 0) => buffs.artisanBonus * (buffs.scaleWithConcentration ? 1 + dc : 1),
    getDrinkConcentration: () => 0,
}));

// parseArtisanBonus above ignores its arguments, so what resolveActionContext
// returns is not what this suite is pinning — only that calling it does not
// throw (the real one reaches a loadout-snapshot feature module this suite
// never mocks).
vi.mock('../../utils/action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({ equipment: buffs.equipment ?? new Map(), drinks: [] }),
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});

vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => buffs.actionStats,
}));

const { computeBestCraftingPlan, collectMissingMaterials, planListCrafts } =
    await import('./crafting-plan-calculator.js');

const COWHIDE = '/items/cowhide';
const LEATHER = '/items/rough_leather';
const BOOTS = '/items/leather_boots';

beforeEach(() => {
    game.blockedActions.clear();
    settings.values = {};
    buffs.artisanBonus = 0;
    buffs.scaleWithConcentration = false;
    buffs.equipment = null;
    buffs.actionStats = { actionTime: 10, totalEfficiency: 100 };
    market.prices = { [COWHIDE]: 10, [LEATHER]: 50, [BOOTS]: 500 };
    market.shopCosts = {};
    market.estimated.clear();
    market.listed.clear();
    game.inventory = [];
    game.queue = [];
    game.itemDetails = {
        [COWHIDE]: { name: 'Cowhide', isTradable: true },
        [LEATHER]: { name: 'Rough Leather', isTradable: true },
        [BOOTS]: { name: 'Leather Boots', isTradable: true },
    };
    game.initClientData = {
        actionDetailMap: {
            '/actions/tailoring/rough_leather': {
                type: '/action_types/tailoring',
                category: '/action_categories/tailoring/material',
                inputItems: [{ itemHrid: COWHIDE, count: 3 }],
                outputItems: [{ itemHrid: LEATHER, count: 1 }],
            },
            '/actions/crafting/leather_boots': {
                type: '/action_types/crafting',
                category: '/action_categories/crafting/feet',
                inputItems: [{ itemHrid: LEATHER, count: 6 }],
                outputItems: [{ itemHrid: BOOTS, count: 1 }],
            },
        },
    };
});

describe('leaf nodes', () => {
    test('coins always cost one each', () => {
        const plan = computeBestCraftingPlan('/items/coin', 250);

        expect(plan).toMatchObject({ strategy: 'buy', unitCost: 1, totalCost: 250, itemName: 'Coin' });
    });

    test('an item with no recipe is bought at its market price', () => {
        const plan = computeBestCraftingPlan(COWHIDE, 7);

        expect(plan.strategy).toBe('buy');
        expect(plan.unitCost).toBe(10);
        expect(plan.totalCost).toBe(70);
        expect(plan.children).toEqual([]);
        expect(plan.actionHrid).toBeNull();
    });

    test('an unpriceable item costs Infinity so it cannot masquerade as free', () => {
        delete market.prices[COWHIDE];

        const plan = computeBestCraftingPlan(COWHIDE, 3);

        expect(plan.buyPrice).toBeNull();
        expect(plan.unitCost).toBe(Infinity);
        expect(plan.totalCost).toBe(Infinity);
    });

    test('a craft cost nobody can know names the materials with no price, through the whole chain', () => {
        delete market.prices[COWHIDE];
        delete market.prices[LEATHER];
        const memo = new Map();

        const boots = computeBestCraftingPlan(BOOTS, 2, 'ask', new Set(), memo);
        expect(boots.craftCost).toBe(Infinity);
        expect(boots.unpriced).toEqual(['Cowhide']);
        // Served from the memo, the leather leg still says why
        expect(computeBestCraftingPlan(LEATHER, 1, 'ask', new Set(), memo).unpriced).toEqual(['Cowhide']);
    });

    test('a bought item whose recipe has an unpriced material still names it', () => {
        delete market.prices[COWHIDE];

        expect(computeBestCraftingPlan(LEATHER, 2)).toMatchObject({
            strategy: 'buy',
            unitCost: 50,
            craftCost: Infinity,
            unpriced: ['Cowhide'],
        });
        // The boots buy that leather, so their cost is known
        expect(computeBestCraftingPlan(BOOTS, 1).unpriced).toBeUndefined();
    });

    test('an untradable item ignores the market and falls back to the shop', () => {
        game.itemDetails[COWHIDE].isTradable = false;
        market.shopCosts[COWHIDE] = 25;

        expect(computeBestCraftingPlan(COWHIDE, 2).unitCost).toBe(25);
    });

    test('the shop price is used only when it undercuts the market', () => {
        market.shopCosts[COWHIDE] = 8;
        expect(computeBestCraftingPlan(COWHIDE, 1).unitCost).toBe(8);

        market.shopCosts[COWHIDE] = 12;
        expect(computeBestCraftingPlan(COWHIDE, 1).unitCost).toBe(10);
    });

    test('an unnamed item falls back to the last path segment', () => {
        game.itemDetails = {};

        expect(computeBestCraftingPlan(COWHIDE, 1).itemName).toBe('cowhide');
    });
});

describe('buy vs craft', () => {
    test('crafts when the recipe beats the listing, and prices the whole tree', () => {
        // boots: 6 leather × (3 cowhide × 10 = 30) = 180 < market 500
        const plan = computeBestCraftingPlan(BOOTS, 1);

        expect(plan.strategy).toBe('craft');
        expect(plan.craftCost).toBe(180);
        expect(plan.unitCost).toBe(180);
        expect(plan.totalCost).toBe(180);
        expect(plan.actionHrid).toBe('/actions/crafting/leather_boots');
        expect(plan.actionsNeeded).toBe(1);

        const leather = plan.children[0];
        expect(leather).toMatchObject({ itemHrid: LEATHER, strategy: 'craft', unitCost: 30 });
        expect(leather.quantity).toBe(6); // 6 per boot
        expect(leather.totalCost).toBe(180);

        const cowhide = leather.children[0];
        expect(cowhide).toMatchObject({ itemHrid: COWHIDE, strategy: 'buy', unitCost: 10 });
        expect(cowhide.quantity).toBe(18); // 3 cowhide × 6 leather
        expect(cowhide.totalCost).toBe(180);
    });

    test('buys when the listing is at or below the craft cost', () => {
        market.prices[LEATHER] = 20; // below the 30 it costs to make

        const plan = computeBestCraftingPlan(LEATHER, 4);

        expect(plan.strategy).toBe('buy');
        expect(plan.unitCost).toBe(20);
        expect(plan.craftCost).toBe(30); // still reported, for the display
        expect(plan.totalCost).toBe(80);
        expect(plan.children).toEqual([]);
        expect(plan.actionsNeeded).toBe(0);
    });

    test('a tie goes to buying', () => {
        market.prices[LEATHER] = 30; // exactly the craft cost

        expect(computeBestCraftingPlan(LEATHER, 1).strategy).toBe('buy');
    });

    test('a cheaper sub-material propagates up into the parent decision', () => {
        market.prices[LEATHER] = 20;

        // boots now cost 6 × 20 = 120 to craft instead of 180
        const plan = computeBestCraftingPlan(BOOTS, 1);

        expect(plan.craftCost).toBe(120);
        expect(plan.children[0].strategy).toBe('buy');
    });

    test('scales quantities and rounds actions up to whole actions', () => {
        const plan = computeBestCraftingPlan(BOOTS, 5);

        expect(plan.actionsNeeded).toBe(5);
        expect(plan.totalCost).toBe(900); // 5 × 180
        expect(plan.children[0].quantity).toBe(30); // 6 leather × 5 boots
        expect(plan.children[0].children[0].quantity).toBe(90); // 3 cowhide × 30 leather
    });
});

describe('multi-output recipes and upgrade items', () => {
    test('shared multi-output intermediates reuse planned surplus across recipe branches', () => {
        // Captured game DTOs: an Advanced Tea Crate needs ten of each Super Tea.
        // Three recipes use crushed pearl, four use crushed amber, and one each
        // use crushed garnet, jade, and amethyst. Each crushed gem action yields
        // fifteen, so the shared needs take 2/3/1/1/1 actions respectively.
        const advancedTeaCrate = '/items/advanced_tea_crate';
        const teaRecipes = [
            [
                '/items/super_milking_tea',
                '/items/milking_tea',
                '/items/moolong_tea_leaf',
                '/items/plum',
                '/items/milking_essence',
                '/items/crushed_pearl',
            ],
            [
                '/items/super_foraging_tea',
                '/items/foraging_tea',
                '/items/moolong_tea_leaf',
                '/items/peach',
                '/items/foraging_essence',
                '/items/crushed_pearl',
            ],
            [
                '/items/super_woodcutting_tea',
                '/items/woodcutting_tea',
                '/items/moolong_tea_leaf',
                '/items/dragon_fruit',
                '/items/woodcutting_essence',
                '/items/crushed_pearl',
            ],
            [
                '/items/super_cooking_tea',
                '/items/cooking_tea',
                '/items/red_tea_leaf',
                '/items/peach',
                '/items/cooking_essence',
                '/items/crushed_amber',
            ],
            [
                '/items/super_brewing_tea',
                '/items/brewing_tea',
                '/items/red_tea_leaf',
                '/items/dragon_fruit',
                '/items/brewing_essence',
                '/items/crushed_amber',
            ],
            [
                '/items/super_alchemy_tea',
                '/items/alchemy_tea',
                '/items/red_tea_leaf',
                '/items/star_fruit',
                '/items/alchemy_essence',
                '/items/crushed_amber',
            ],
            [
                '/items/super_enhancing_tea',
                '/items/enhancing_tea',
                '/items/red_tea_leaf',
                '/items/star_fruit',
                '/items/enhancing_essence',
                '/items/crushed_amber',
            ],
            [
                '/items/super_cheesesmithing_tea',
                '/items/cheesesmithing_tea',
                '/items/emp_tea_leaf',
                '/items/peach',
                '/items/cheesesmithing_essence',
                '/items/crushed_garnet',
            ],
            [
                '/items/super_crafting_tea',
                '/items/crafting_tea',
                '/items/emp_tea_leaf',
                '/items/dragon_fruit',
                '/items/crafting_essence',
                '/items/crushed_jade',
            ],
            [
                '/items/super_tailoring_tea',
                '/items/tailoring_tea',
                '/items/emp_tea_leaf',
                '/items/star_fruit',
                '/items/tailoring_essence',
                '/items/crushed_amethyst',
            ],
        ];
        const crushedOutputs = [
            ['/items/crushed_pearl', '/items/pearl'],
            ['/items/crushed_amber', '/items/amber'],
            ['/items/crushed_garnet', '/items/garnet'],
            ['/items/crushed_jade', '/items/jade'],
            ['/items/crushed_amethyst', '/items/amethyst'],
        ];
        const itemHrids = [advancedTeaCrate, ...teaRecipes.flat(), ...crushedOutputs.flat()];
        for (const itemHrid of itemHrids) {
            game.itemDetails[itemHrid] = { name: itemHrid.split('/').pop(), isTradable: true };
            market.prices[itemHrid] = 1000;
        }

        game.initClientData.actionDetailMap['/actions/brewing/advanced_tea_crate'] = {
            type: '/action_types/brewing',
            category: '/action_categories/brewing/labyrinth',
            inputItems: teaRecipes.map(([tea]) => ({ itemHrid: tea, count: 10 })),
            outputItems: [{ itemHrid: advancedTeaCrate, count: 1 }],
        };
        for (const [tea, baseTea, leaf, fruit, essence, crushed] of teaRecipes) {
            game.initClientData.actionDetailMap[`/actions/brewing/${tea.split('/').pop()}`] = {
                type: '/action_types/brewing',
                category: '/action_categories/brewing/tea',
                inputItems: [
                    { itemHrid: leaf, count: 1 },
                    { itemHrid: fruit, count: 1 },
                    { itemHrid: essence, count: 2 },
                    { itemHrid: crushed, count: 1 },
                ],
                upgradeItemHrid: baseTea,
                outputItems: [{ itemHrid: tea, count: 1 }],
            };
        }
        for (const [crushed, baseGem] of crushedOutputs) {
            game.initClientData.actionDetailMap[`/actions/crafting/${crushed.split('/').pop()}`] = {
                type: '/action_types/crafting',
                category: '/action_categories/crafting/special',
                inputItems: [{ itemHrid: baseGem, count: 1 }],
                outputItems: [{ itemHrid: crushed, count: 15 }],
            };
        }

        const plan = computeBestCraftingPlan(advancedTeaCrate, 1, 'ask', new Set(), new Map(), 0, undefined, true);
        const missing = collectMissingMaterials(plan, []);
        const baseCounts = Object.fromEntries(missing.map(({ itemHrid, missing: count }) => [itemHrid, count]));

        expect(plan.children).toHaveLength(10);
        expect(baseCounts).toMatchObject({
            '/items/amber': 3,
            '/items/pearl': 2,
            '/items/garnet': 1,
            '/items/jade': 1,
            '/items/amethyst': 1,
        });
        expect(
            collectMissingMaterials(plan, [{ itemHrid: '/items/crushed_amber', count: 1 }]).find(
                (line) => line.itemHrid === '/items/amber'
            )
        ).toMatchObject({ missing: 3, required: 3 });
    });

    test('splits the input cost across every unit the action produces', () => {
        // 1 shaft (10) → 2 arrows, so an arrow costs 5 to craft, below its 8 listing
        game.itemDetails['/items/arrow'] = { name: 'Arrow', isTradable: true };
        game.itemDetails['/items/shaft'] = { name: 'Shaft', isTradable: true };
        market.prices['/items/arrow'] = 8;
        market.prices['/items/shaft'] = 10;
        game.initClientData.actionDetailMap['/actions/crafting/arrow'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/ammo',
            inputItems: [{ itemHrid: '/items/shaft', count: 1 }],
            outputItems: [{ itemHrid: '/items/arrow', count: 2 }],
        };

        const plan = computeBestCraftingPlan('/items/arrow', 5);

        expect(plan.strategy).toBe('craft');
        expect(plan.unitCost).toBe(5);
        expect(plan.totalCost).toBe(25);
        expect(plan.actionsNeeded).toBe(3); // ceil(5 / 2)
        expect(plan.children[0].quantity).toBe(3); // 1 shaft per action
    });

    test('a multi-output intermediate is sized in whole actions below the root too', () => {
        // 3 shafts → 2 arrows; a quiver takes 5 arrows, which is 3 arrow crafts and 9 shafts
        game.itemDetails['/items/arrow'] = { name: 'Arrow', isTradable: true };
        game.itemDetails['/items/shaft'] = { name: 'Shaft', isTradable: true };
        game.itemDetails['/items/quiver'] = { name: 'Quiver', isTradable: true };
        market.prices['/items/arrow'] = 100;
        market.prices['/items/shaft'] = 10;
        market.prices['/items/quiver'] = 9999;
        game.initClientData.actionDetailMap['/actions/crafting/arrow'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/ammo',
            inputItems: [{ itemHrid: '/items/shaft', count: 3 }],
            outputItems: [{ itemHrid: '/items/arrow', count: 2 }],
        };
        game.initClientData.actionDetailMap['/actions/crafting/quiver'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/ammo',
            inputItems: [{ itemHrid: '/items/arrow', count: 5 }],
            outputItems: [{ itemHrid: '/items/quiver', count: 1 }],
        };

        const arrows = computeBestCraftingPlan('/items/quiver', 1).children[0];

        expect(arrows).toMatchObject({ strategy: 'craft', quantity: 5, actionsNeeded: 3 });
        expect(arrows.children[0].quantity).toBe(9);
        expect(collectMissingMaterials(computeBestCraftingPlan('/items/quiver', 1), [])).toEqual([
            expect.objectContaining({ itemHrid: '/items/shaft', missing: 9 }),
        ]);
    });

    test('an upgrade item is charged once per action and skips the artisan discount', () => {
        // Reinforced boots: 2 leather + the boots themselves
        game.itemDetails['/items/reinforced_boots'] = { name: 'Reinforced Boots', isTradable: true };
        market.prices['/items/reinforced_boots'] = 9999;
        game.initClientData.actionDetailMap['/actions/crafting/reinforced_boots'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/feet',
            inputItems: [{ itemHrid: LEATHER, count: 2 }],
            upgradeItemHrid: BOOTS,
            outputItems: [{ itemHrid: '/items/reinforced_boots', count: 1 }],
        };
        buffs.artisanBonus = 0.5; // halves every input, must not touch the upgrade item

        // With the tea running the whole tree gets cheaper:
        //   leather = 3 × 0.5 = 1.5 cowhide × 10 = 15
        //   boots   = 6 × 0.5 = 3 leather × 15   = 45
        // reinforced = (2 × 0.5 = 1 leather × 15) + one WHOLE boot at 45 = 60
        // The upgrade line is 45, not 22.5 — the discount stops at the inputs.
        const plan = computeBestCraftingPlan('/items/reinforced_boots', 1);

        expect(plan.craftCost).toBe(60);
        expect(plan.children[1].unitCost).toBe(45);
        expect(plan.children.map((c) => c.itemHrid)).toEqual([LEATHER, BOOTS]);
        expect(plan.children[1].quantity).toBe(1);
    });
});

describe('artisan tea', () => {
    test('reduces input counts and the resulting craft cost', () => {
        buffs.artisanBonus = 0.1;

        // leather: 3 × 0.9 = 2.7 cowhide × 10 = 27 (vs 30 without tea)
        const leather = computeBestCraftingPlan(LEATHER, 1);
        expect(leather.craftCost).toBeCloseTo(27, 10);
        expect(leather.children[0].quantity).toBe(3); // 2.7 rounded up to whole hides

        // boots: 6 × 0.9 = 5.4 leather × 27 = 145.8
        const boots = computeBestCraftingPlan(BOOTS, 1);
        expect(boots.craftCost).toBeCloseTo(145.8, 10);
    });
});

describe('collectMissingMaterials tradability', () => {
    test('a known input with no isTradable field (the game omits it when untradable) is not tradeable', () => {
        const plan = computeBestCraftingPlan(BOOTS, 1);
        delete game.itemDetails[COWHIDE].isTradable;

        const missing = collectMissingMaterials(plan, []);

        expect(missing.find((m) => m.itemHrid === COWHIDE).isTradeable).toBe(false);
    });

    test('an input with no item details at all keeps counting as tradeable', () => {
        const plan = computeBestCraftingPlan(BOOTS, 1);
        delete game.itemDetails[COWHIDE];

        const missing = collectMissingMaterials(plan, []);

        expect(missing.find((m) => m.itemHrid === COWHIDE).isTradeable).toBe(true);
    });
});

describe('artisan requirement mode', () => {
    // One craft consumes whole units, so a 2.7-hide craft can take 3. The
    // "Missing materials: Artisan requirement mode" setting decides whether a
    // shopping list averages that saving or covers every craft's worst case —
    // and the plan's shopping list, Buy button and walks read these quantities.
    beforeEach(() => {
        buffs.artisanBonus = 0.1;
    });

    test('expected value averages the saving over the run, as before', () => {
        expect(computeBestCraftingPlan(LEATHER, 5).children[0].quantity).toBe(14); // ceil(2.7 × 5)
        expect(collectMissingMaterials(computeBestCraftingPlan(BOOTS, 1), [])).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 17, required: 17, isTradeable: true },
        ]);
    });

    test('worst-case bills every craft its rounded-up input', () => {
        settings.values.actions_artisanMaterialMode = 'worst-case';

        // 5 leather crafts at 2.7 hides can take 3 each: 15. Billing ceil(13.5) = 14
        // leaves the fifth craft one hide short.
        expect(computeBestCraftingPlan(LEATHER, 5).children[0].quantity).toBe(15);
    });

    describe('with Invigoration (a chance to double the Artisan Tea)', () => {
        // LEATHER takes 3 hides a craft: 33% Artisan is 2.01 a craft as it is (bills 3), 1.02 doubled, and the
        // weighted reduction at G6 (12%) is 1.89 (bills 2). A craft without a proc needs 3, so worst-case buys 3.
        beforeEach(() => {
            buffs.artisanBonus = 0.33;
            buffs.scaleWithConcentration = true;
            // Invigoration is for cooking and brewing only
            for (const action of Object.values(game.initClientData.actionDetailMap)) {
                action.type = '/action_types/cooking';
            }
            buffs.equipment = attachTalismanBonuses(new Map(), {
                noncombat: { invigoration: 0.12 },
                buffs: {},
                combat: {},
            });
        });

        test('worst-case bills the no-proc outcome, so a craft without a proc is not short', () => {
            settings.values.actions_artisanMaterialMode = 'worst-case';
            const plan = computeBestCraftingPlan(LEATHER, 5);
            expect(plan.children[0].quantity).toBe(15); // ceil(2.01) x 5; the mix would have bought ceil(1.89) x 5 = 10
        });

        test('expected value keeps the mix: ceil(5 x 3 x (1 - 0.3696))', () => {
            expect(computeBestCraftingPlan(LEATHER, 5).children[0].quantity).toBe(10);
        });

        test('a memoised intermediate rebuilt for a remainder bills the same way', () => {
            settings.values.actions_artisanMaterialMode = 'worst-case';
            const plan = computeBestCraftingPlan(BOOTS, 1);
            const leather = plan.children[0];
            const rebuilt = collectMissingMaterials(plan, []).find((m) => m.itemHrid === COWHIDE);
            // every leather craft bills 3 hides, never 2
            expect(rebuilt.required).toBe(leather.quantity * 3);
        });
    });

    test('worst-case holds through a memoised intermediate, so the last leather craft is not short', () => {
        settings.values.actions_artisanMaterialMode = 'worst-case';

        // 1 boot: 6 × 0.9 = 5.4 leather, a craft can take 6. Six leather crafts at
        // 2.7 hides can take 18. The leather node is rebuilt from the memo, which
        // used to scale 2.7 hides a unit linearly: 16.2, billed as 17.
        const plan = computeBestCraftingPlan(BOOTS, 1);
        expect(plan.children[0].quantity).toBe(6);
        expect(plan.children[0].children[0].quantity).toBe(18);
        expect(collectMissingMaterials(plan, [])).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 18, required: 18, isTradeable: true },
        ]);
    });

    test('hybrid takes the worst case below 100 actions and the average at 100 or more', () => {
        settings.values.actions_artisanMaterialMode = 'hybrid';

        expect(computeBestCraftingPlan(LEATHER, 5).children[0].quantity).toBe(15); // ceil(2.7) × 5
        expect(computeBestCraftingPlan(LEATHER, 150).children[0].quantity).toBe(405); // ceil(2.7 × 150)
    });

    test('an owned-intermediate remainder that crosses hybrid’s 100-action threshold re-rounds for its own size', () => {
        settings.values.actions_artisanMaterialMode = 'hybrid';

        // 25 boots need 150 leather crafts — 150 ≥ 100, so the tree above is
        // priced/sized at hybrid's expected-value rounding: ceil(2.7 × 150) = 405
        // cowhide (see the boots child's quantity below).
        const plan = computeBestCraftingPlan(BOOTS, 25);
        const leather = plan.children[0];
        expect(leather.actionsNeeded).toBe(150);
        expect(leather.children[0].quantity).toBe(405);

        // Owning 110 of the 150 leather leaves a remainder of 40 actions — under
        // 100, so hybrid re-rounds THAT remainder at worst-case: ceil(2.7) × 40 =
        // 120. Linearly scaling the full run's 405 by 40/150 gives 108 instead,
        // which is what this test used to see and is 12 cowhide short of what
        // the 40 remaining leather crafts (rounded up each) actually need.
        const missing = collectMissingMaterials(plan, [{ itemHrid: LEATHER, count: 110 }]);
        expect(missing).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 120, required: 120, isTradeable: true },
        ]);
    });

    test('the upgrade item is one per craft whatever the mode', () => {
        settings.values.actions_artisanMaterialMode = 'worst-case';
        game.itemDetails['/items/reinforced_boots'] = { name: 'Reinforced Boots', isTradable: true };
        market.prices['/items/reinforced_boots'] = 9999;
        game.initClientData.actionDetailMap['/actions/crafting/reinforced_boots'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/feet',
            inputItems: [{ itemHrid: LEATHER, count: 2 }],
            upgradeItemHrid: BOOTS,
            outputItems: [{ itemHrid: '/items/reinforced_boots', count: 1 }],
        };

        const plan = computeBestCraftingPlan('/items/reinforced_boots', 3);
        expect(plan.children[0].quantity).toBe(6); // ceil(1.8) × 3
        expect(plan.children[1]).toMatchObject({ itemHrid: BOOTS, quantity: 3 });
    });
});

describe('planning flags', () => {
    test('buyRawOnly crafts anything with a recipe even when buying is cheaper', () => {
        market.prices[LEATHER] = 20; // buying would normally win

        const plan = computeBestCraftingPlan(BOOTS, 1, 'ask', new Set(), new Map(), 0, 15, true);

        expect(plan.children[0].strategy).toBe('craft');
        expect(plan.children[0].unitCost).toBe(30);
        expect(plan.craftCost).toBe(180);
    });

    test('forceRootCraft crafts the target only, leaving children free to be bought', () => {
        market.prices[BOOTS] = 100; // cheaper than the 180 it costs to make
        market.prices[LEATHER] = 20;

        const plan = computeBestCraftingPlan(BOOTS, 1, 'ask', new Set(), new Map(), 0, 15, false, true);

        expect(plan.strategy).toBe('craft');
        expect(plan.unitCost).toBe(120); // 6 × 20 bought leather
        expect(plan.children[0].strategy).toBe('buy');
    });

    test('skipProcessing buys material-conversion outputs instead of making them', () => {
        // rough leather's action category ends in /material
        const plan = computeBestCraftingPlan(BOOTS, 1, 'ask', new Set(), new Map(), 0, 15, false, false, 0, true);

        expect(plan.children[0].strategy).toBe('buy');
        expect(plan.children[0].unitCost).toBe(50);
        expect(plan.craftCost).toBe(300); // 6 × 50
    });

    test('the depth limit forces everything below it to be bought', () => {
        const plan = computeBestCraftingPlan(BOOTS, 1, 'ask', new Set(), new Map(), 0, 1);

        expect(plan.strategy).toBe('craft');
        expect(plan.children[0].strategy).toBe('buy');
        expect(plan.children[0].unitCost).toBe(50);
        expect(plan.craftCost).toBe(300);
    });

    test('a maxDepth of zero buys the target outright', () => {
        const plan = computeBestCraftingPlan(BOOTS, 2, 'ask', new Set(), new Map(), 0, 0);

        expect(plan.strategy).toBe('buy');
        expect(plan.totalCost).toBe(1000);
    });

    test('time cost is charged per action at the requested hourly rate', () => {
        // 10s action at 100% efficiency → 10 / 2 = 5s per leather
        // 5s × (7200 / 3600 per second) = 10 gold → craft cost 30 + 10 = 40
        const plan = computeBestCraftingPlan(LEATHER, 1, 'ask', new Set(), new Map(), 0, 15, false, false, 7200);

        expect(plan.craftCost).toBeCloseTo(40, 10);
        expect(plan.strategy).toBe('craft'); // still under the 50 listing
        // Time decides, and is not among the coins, from the memo either
        expect([plan.totalCoins, plan.totalCost]).toEqual([30, 40]);
        const memo = new Map();
        for (let read = 0; read < 2; read++) {
            const three = computeBestCraftingPlan(LEATHER, 3, 'ask', new Set(), memo, 0, 15, false, false, 7200);
            expect([three.totalCoins, three.totalCost]).toEqual([90, 120]);
        }
    });

    test('enough time cost flips a craft into a buy', () => {
        // 5s per leather at 36,000/hour = 50 gold → craft 80 > listing 50
        const plan = computeBestCraftingPlan(LEATHER, 1, 'ask', new Set(), new Map(), 0, 15, false, false, 36000);

        expect(plan.craftCost).toBeCloseTo(80, 10);
        expect(plan.strategy).toBe('buy');
    });
});

describe('recursion safety', () => {
    test('a circular recipe stops at the repeat and buys instead of looping', () => {
        game.itemDetails['/items/a'] = { name: 'A', isTradable: true };
        game.itemDetails['/items/b'] = { name: 'B', isTradable: true };
        market.prices['/items/a'] = 100;
        market.prices['/items/b'] = 40;
        game.initClientData.actionDetailMap = {
            '/actions/x/a': {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: '/items/b', count: 1 }],
                outputItems: [{ itemHrid: '/items/a', count: 1 }],
            },
            '/actions/x/b': {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: '/items/a', count: 1 }],
                outputItems: [{ itemHrid: '/items/b', count: 1 }],
            },
        };

        // A → craft from B; B → its input A is already on the stack, so A is bought at 100,
        // making B cost 100 to craft vs 40 to buy → B is bought → A costs 40 to craft.
        const plan = computeBestCraftingPlan('/items/a', 1);

        expect(plan.strategy).toBe('craft');
        expect(plan.craftCost).toBe(40);
        expect(plan.children[0]).toMatchObject({ itemHrid: '/items/b', strategy: 'buy' });
    });

    test('two recipes that consume each other terminate even when both are worth crafting', () => {
        // A: 1 B → 1 A, market 100.  B: 1 A → 2 B, market 150.
        // B crafts at 50 (A bought at 100, split over 2 outputs) and A then
        // crafts at 50 — BOTH end up memoised as 'craft', and the memo path
        // used to re-expand each one's children into the other forever
        // (neither `visited` nor the depth limit was checked before the memo),
        // overflowing the stack on a single call.
        game.itemDetails['/items/a'] = { name: 'A', isTradable: true };
        game.itemDetails['/items/b'] = { name: 'B', isTradable: true };
        market.prices['/items/a'] = 100;
        market.prices['/items/b'] = 150;
        game.initClientData.actionDetailMap = {
            '/actions/x/a': {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: '/items/b', count: 1 }],
                outputItems: [{ itemHrid: '/items/a', count: 1 }],
            },
            '/actions/x/b': {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: '/items/a', count: 1 }],
                outputItems: [{ itemHrid: '/items/b', count: 2 }],
            },
        };

        const plan = computeBestCraftingPlan('/items/a', 1);

        expect(plan.strategy).toBe('craft');
        expect(plan.craftCost).toBe(50);
        expect(plan.children[0].itemHrid).toBe('/items/b');
    });

    test('a memoised item keeps its decision and re-expands children for the new quantity', () => {
        // Two boot recipes sharing rough leather, so the second hits the memo
        game.itemDetails['/items/leather_gloves'] = { name: 'Leather Gloves', isTradable: true };
        market.prices['/items/leather_gloves'] = 500;
        game.initClientData.actionDetailMap['/actions/crafting/leather_gloves'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/hands',
            inputItems: [
                { itemHrid: LEATHER, count: 6 },
                { itemHrid: LEATHER, count: 2 },
            ],
            outputItems: [{ itemHrid: '/items/leather_gloves', count: 1 }],
        };

        const plan = computeBestCraftingPlan('/items/leather_gloves', 1);

        // 8 leather at the memoised unit cost of 30 = 240
        expect(plan.craftCost).toBe(240);
        expect(plan.children[1]).toMatchObject({ itemHrid: LEATHER, strategy: 'craft', unitCost: 30 });
        expect(plan.children[1].quantity).toBe(2);
        expect(plan.children[1].children[0].quantity).toBe(6); // 3 cowhide × 2 leather
    });
});

describe('collectMissingMaterials', () => {
    test('a multi-output recipe is billed per action, not per unit of output', () => {
        // 1 shaft → 2 arrows. 20 arrows = 10 actions = 10 shafts. The display
        // used to scale a one-unit plan's buy counts by numActions × outputCount,
        // billing 20 shafts here — double what ten actions consume.
        game.itemDetails['/items/arrow'] = { name: 'Arrow', isTradable: true };
        game.itemDetails['/items/shaft'] = { name: 'Shaft', isTradable: true };
        market.prices['/items/arrow'] = 8;
        market.prices['/items/shaft'] = 10;
        game.initClientData.actionDetailMap['/actions/crafting/arrow'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/ammo',
            inputItems: [{ itemHrid: '/items/shaft', count: 1 }],
            outputItems: [{ itemHrid: '/items/arrow', count: 2 }],
        };

        const plan = computeBestCraftingPlan('/items/arrow', 20);
        const missing = collectMissingMaterials(plan, [{ itemHrid: '/items/shaft', count: 4 }]);

        expect(missing).toEqual([
            { itemHrid: '/items/shaft', itemName: 'Shaft', missing: 6, required: 10, isTradeable: true },
        ]);
    });

    test('aggregates branches, skips coins, ignores enhanced copies, drops covered lines', () => {
        const plan = {
            strategy: 'craft',
            children: [
                { strategy: 'buy', itemHrid: COWHIDE, itemName: 'Cowhide', quantity: 5, children: [] },
                {
                    strategy: 'craft',
                    children: [
                        { strategy: 'buy', itemHrid: COWHIDE, itemName: 'Cowhide', quantity: 2.5, children: [] },
                        { strategy: 'buy', itemHrid: '/items/coin', itemName: 'Coin', quantity: 100, children: [] },
                        { strategy: 'buy', itemHrid: LEATHER, itemName: 'Rough Leather', quantity: 2, children: [] },
                    ],
                },
            ],
        };

        const missing = collectMissingMaterials(plan, [
            { itemHrid: COWHIDE, count: 3 },
            { itemHrid: COWHIDE, count: 50, enhancementLevel: 2 }, // not a material
            { itemHrid: LEATHER, count: 2 }, // fully covered — dropped
        ]);

        // 5 + 2.5 across branches → ceil(7.5) = 8 needed, 3 held → 5 short
        expect(missing).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 5, required: 8, isTradeable: true },
        ]);
    });

    test('a copy equipped or listed on the market does not count as stock', () => {
        // Before this fix, `collectMissingMaterials` summed every row's count
        // regardless of where the item sat, so 8 cowhide worn in a slot (or
        // sitting on a market listing) read exactly like 8 cowhide in the bag:
        // needed 8, "held" 8, nothing missing. The recipe cannot spend either —
        // only a row actually in `/item_locations/inventory` may be credited.
        const plan = {
            strategy: 'craft',
            children: [{ strategy: 'buy', itemHrid: COWHIDE, itemName: 'Cowhide', quantity: 8, children: [] }],
        };

        const missing = collectMissingMaterials(plan, [
            { itemHrid: COWHIDE, count: 5, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: COWHIDE, count: 8, itemLocationHrid: '/item_locations/main_hand' },
            { itemHrid: COWHIDE, count: 8, itemLocationHrid: '/item_locations/marketplace' },
        ]);

        // Only the 5 in the bag counts; needed 8, so 3 are missing — not zero
        expect(missing).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 3, required: 8, isTradeable: true },
        ]);
    });
});

describe('collectMissingMaterials — owned intermediates', () => {
    test('buy legs preserve owned units in required totals for callers that net inventory', () => {
        const plan = {
            strategy: 'craft',
            quantity: 1,
            children: [{ strategy: 'buy', itemHrid: COWHIDE, itemName: 'Cowhide', quantity: 100, children: [] }],
        };

        expect(collectMissingMaterials(plan, [{ itemHrid: COWHIDE, count: 40 }])).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 60, required: 100, isTradeable: true },
        ]);
    });

    test('later crushed amber production does not retroactively reduce an earlier buy leg', () => {
        const plan = {
            strategy: 'craft',
            quantity: 1,
            children: [
                {
                    strategy: 'buy',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 6,
                    children: [],
                },
                {
                    strategy: 'craft',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 10,
                    actionsNeeded: 1,
                    outputCount: 15,
                    children: [
                        { strategy: 'buy', itemHrid: '/items/amber', itemName: 'Amber', quantity: 1, children: [] },
                    ],
                },
            ],
        };

        expect(collectMissingMaterials(plan, [])).toEqual([
            { itemHrid: '/items/crushed_amber', itemName: 'Crushed Amber', missing: 6, required: 6, isTradeable: true },
            { itemHrid: '/items/amber', itemName: 'Amber', missing: 1, required: 1, isTradeable: true },
        ]);
    });

    test('planned multi-output surplus offsets a buy leg without replacing owned-inventory addback', () => {
        const plan = {
            strategy: 'craft',
            quantity: 1,
            children: [
                {
                    strategy: 'craft',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 10,
                    outputCount: 15,
                    actionsNeeded: 1,
                    children: [
                        { strategy: 'buy', itemHrid: '/items/amber', itemName: 'Amber', quantity: 1, children: [] },
                    ],
                },
                {
                    strategy: 'buy',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 8,
                    children: [],
                },
            ],
        };

        const missing = collectMissingMaterials(plan, [{ itemHrid: '/items/crushed_amber', count: 2 }]);

        expect(missing).toEqual([
            { itemHrid: '/items/amber', itemName: 'Amber', missing: 1, required: 1, isTradeable: true },
            { itemHrid: '/items/crushed_amber', itemName: 'Crushed Amber', missing: 1, required: 3, isTradeable: true },
        ]);
    });

    test('an owned intermediate is credited before its node is expanded', () => {
        // 10 boots = 60 rough leather = 180 cowhide. Owning 24 leather leaves 36
        // to craft, so only 108 cowhide is short — the leather is not re-expanded.
        const plan = computeBestCraftingPlan(BOOTS, 10);
        const missing = collectMissingMaterials(plan, [{ itemHrid: LEATHER, count: 24 }]);

        expect(missing).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 108, required: 108, isTradeable: true },
        ]);
    });

    test('a fully owned intermediate leaves nothing missing, and is not itself listed', () => {
        const plan = computeBestCraftingPlan(BOOTS, 10);
        const missing = collectMissingMaterials(plan, [{ itemHrid: LEATHER, count: 60 }]);

        expect(missing).toEqual([]);
    });

    test('the root is never credited from inventory', () => {
        // Owning the boots must not shrink the run the player asked for.
        const plan = computeBestCraftingPlan(BOOTS, 10);
        const missing = collectMissingMaterials(plan, [{ itemHrid: BOOTS, count: 10 }]);

        expect(missing).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 180, required: 180, isTradeable: true },
        ]);
    });

    test('one stock of an intermediate cannot cover two nodes that hold it', () => {
        // A set is 1 pair of boots (6 leather) + 2 loose leather: leather appears
        // at two craft nodes. 5 owned covers the first node's 6 and nothing else,
        // so 1 + 2 leather remain = 9 cowhide. Crediting 5 twice would say 3.
        const SET = '/items/leather_set';
        game.itemDetails[SET] = { name: 'Leather Set', isTradable: true };
        market.prices[SET] = 5000;
        game.initClientData.actionDetailMap['/actions/crafting/leather_set'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/equipment',
            inputItems: [
                { itemHrid: BOOTS, count: 1 },
                { itemHrid: LEATHER, count: 2 },
            ],
            outputItems: [{ itemHrid: SET, count: 1 }],
        };

        const plan = computeBestCraftingPlan(SET, 1);
        const missing = collectMissingMaterials(plan, [{ itemHrid: LEATHER, count: 5 }]);

        expect(missing).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 9, required: 9, isTradeable: true },
        ]);
    });

    test('a buy-strategy leaf still credits inventory exactly as before', () => {
        const plan = computeBestCraftingPlan(BOOTS, 1);
        const missing = collectMissingMaterials(plan, [{ itemHrid: COWHIDE, count: 10 }]);

        expect(missing).toEqual([
            { itemHrid: COWHIDE, itemName: 'Cowhide', missing: 8, required: 18, isTradeable: true },
        ]);
    });

    test('a partly-owned multi-output intermediate bills only the actions the remainder needs', () => {
        // 1 log → 3 planks; a table takes 10 planks, so the plank node is 10 units
        // in 4 actions. Owning 7 leaves 3 planks — exactly one action, one log.
        // Sizing the remainder from actionsNeeded / quantity reads the yield as
        // 2.5 planks per action instead of 3, charged 2 actions, and bought a log
        // the plan never consumes.
        const LOG = '/items/log';
        const PLANK = '/items/plank';
        const TABLE = '/items/table';
        game.itemDetails[LOG] = { name: 'Log', isTradable: true };
        game.itemDetails[PLANK] = { name: 'Plank', isTradable: true };
        game.itemDetails[TABLE] = { name: 'Table', isTradable: true };
        market.prices[LOG] = 20;
        market.prices[PLANK] = 50;
        market.prices[TABLE] = 5000;
        game.initClientData.actionDetailMap['/actions/crafting/plank'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/equipment',
            inputItems: [{ itemHrid: LOG, count: 1 }],
            outputItems: [{ itemHrid: PLANK, count: 3 }],
        };
        game.initClientData.actionDetailMap['/actions/crafting/table'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/equipment',
            inputItems: [{ itemHrid: PLANK, count: 10 }],
            outputItems: [{ itemHrid: TABLE, count: 1 }],
        };

        const plan = computeBestCraftingPlan(TABLE, 1);
        expect(plan.children[0]).toMatchObject({ itemHrid: PLANK, quantity: 10, actionsNeeded: 4, outputCount: 3 });

        expect(collectMissingMaterials(plan, [])).toEqual([
            { itemHrid: LOG, itemName: 'Log', missing: 4, required: 4, isTradeable: true },
        ]);
        // 3 planks left = 1 action = 1 log
        expect(collectMissingMaterials(plan, [{ itemHrid: PLANK, count: 7 }])).toEqual([
            { itemHrid: LOG, itemName: 'Log', missing: 1, required: 1, isTradeable: true },
        ]);
        // 4 planks left = 2 actions = 2 logs — a whole-action remainder was always right
        expect(collectMissingMaterials(plan, [{ itemHrid: PLANK, count: 6 }])).toEqual([
            { itemHrid: LOG, itemName: 'Log', missing: 2, required: 2, isTradeable: true },
        ]);
        // 9 planks left = 3 actions = 3 logs
        expect(collectMissingMaterials(plan, [{ itemHrid: PLANK, count: 1 }])).toEqual([
            { itemHrid: LOG, itemName: 'Log', missing: 3, required: 3, isTradeable: true },
        ]);
    });
});

describe('missing game data', () => {
    test('an item is bought when the recipe book is unavailable', () => {
        game.initClientData = null;

        const plan = computeBestCraftingPlan(BOOTS, 1);

        expect(plan.strategy).toBe('buy');
        expect(plan.unitCost).toBe(500);
    });
});

describe('thin-market re-route', () => {
    // Helper: call the planner with the thin-market setting on and a fixed
    // best-ask-size table. Positions 8–11 (buyRawOnly, forceRootCraft,
    // timeCost, skipProcessing) are left at their defaults unless overridden.
    const plan = (itemHrid, quantity, askQtyByHrid, opts = {}) =>
        computeBestCraftingPlan(
            itemHrid,
            quantity,
            'ask',
            new Set(),
            new Map(),
            0,
            undefined,
            opts.buyRawOnly ?? false,
            opts.forceRootCraft ?? false,
            0,
            opts.skipProcessing ?? false,
            opts.thinMarket ?? true,
            (hrid) => (hrid in askQtyByHrid ? askQtyByHrid[hrid] : null)
        );

    beforeEach(() => {
        // Leather now lists below its craft cost, so the plan buys it by default.
        market.prices[LEATHER] = 20; // craft cost is 30
    });

    test('a buy leg whose ask cannot cover the need re-routes to craft', () => {
        // Boots need 6 leather; only 3 rest at the best ask → craft the leather.
        const p = plan(BOOTS, 1, { [LEATHER]: 3 });
        const leather = p.children[0];
        expect(leather.itemHrid).toBe(LEATHER);
        expect(leather.strategy).toBe('craft');
        expect(leather.unitCost).toBe(30); // craft cost, not the unachievable 20
        expect(leather.thinMarketRerouted).toBe(true);
        expect(leather.children[0].itemHrid).toBe(COWHIDE);
    });

    test('the re-routed plan total reflects the craft path, not the thin buy', () => {
        // Buy path would be 6 × 20 = 120; craft path is 6 × 30 = 180.
        const p = plan(BOOTS, 1, { [LEATHER]: 3 });
        expect(p.children[0].totalCost).toBe(180);
    });

    test('an ask at or above the need stays a buy', () => {
        const p = plan(BOOTS, 1, { [LEATHER]: 6 }); // exactly enough
        expect(p.children[0].strategy).toBe('buy');
        expect(p.children[0].unitCost).toBe(20);
        expect(p.children[0].thinMarketRerouted).toBeUndefined();
    });

    test('no mooket sighting leaves the buy in place (setting on)', () => {
        const p = plan(BOOTS, 1, {}); // getAskQty returns null for leather
        expect(p.children[0].strategy).toBe('buy');
        expect(p.children[0].unitCost).toBe(20);
    });

    test('a zero ask size is treated as no-depth, not zero-listed, and stays buy', () => {
        // askQty 0 is what a snapshot-only sighting stores; it is not a positive
        // "too few listed" signal, so the feature must not act on it.
        const p = plan(BOOTS, 1, { [LEATHER]: 0 });
        expect(p.children[0].strategy).toBe('buy');
    });

    test('the setting off ignores mooket entirely', () => {
        const p = plan(BOOTS, 1, { [LEATHER]: 1 }, { thinMarket: false });
        expect(p.children[0].strategy).toBe('buy');
        expect(p.children[0].unitCost).toBe(20);
    });

    test('a thin raw material with no recipe stays a buy — crafting is impossible', () => {
        // Cowhide has no recipe; even a lone unit at the ask cannot re-route.
        const p = plan(COWHIDE, 10, { [COWHIDE]: 1 });
        expect(p.strategy).toBe('buy');
        expect(p.children).toEqual([]);
    });

    test('captured Super Tea tasks can choose craft, buy, then craft for Crushed Amber', () => {
        // Captured game recipe metadata: these three actions each consume one
        // Crushed Amber per action, and Crushed Amber crafts one Amber into 15.
        // Different task quantities can straddle the same six-unit best ask.
        const recipes = [
            ['/items/super_cooking_tea', '/items/cooking_tea', '/items/peach', '/items/cooking_essence'],
            ['/items/super_brewing_tea', '/items/brewing_tea', '/items/dragon_fruit', '/items/brewing_essence'],
            ['/items/super_alchemy_tea', '/items/alchemy_tea', '/items/star_fruit', '/items/alchemy_essence'],
        ];
        const redTeaLeaf = '/items/red_tea_leaf';
        const crushedAmber = '/items/crushed_amber';
        const amber = '/items/amber';
        for (const itemHrid of [redTeaLeaf, crushedAmber, amber, ...recipes.flat()]) {
            game.itemDetails[itemHrid] = { name: itemHrid.split('/').pop(), isTradable: true };
            market.prices[itemHrid] = 10;
        }
        market.prices[crushedAmber] = 5;
        market.prices[amber] = 200;
        for (const [tea, baseTea, fruit, essence] of recipes) {
            game.initClientData.actionDetailMap[`/actions/brewing/${tea.split('/').pop()}`] = {
                type: '/action_types/brewing',
                category: '/action_categories/brewing/tea',
                inputItems: [
                    { itemHrid: redTeaLeaf, count: 1 },
                    { itemHrid: fruit, count: 1 },
                    { itemHrid: essence, count: 2 },
                    { itemHrid: crushedAmber, count: 1 },
                ],
                upgradeItemHrid: baseTea,
                outputItems: [{ itemHrid: tea, count: 1 }],
            };
        }
        game.initClientData.actionDetailMap['/actions/crafting/crushed_amber'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/special',
            inputItems: [{ itemHrid: amber, count: 1 }],
            outputItems: [{ itemHrid: crushedAmber, count: 15 }],
        };

        const forTask = (teaHrid, quantity) => plan(teaHrid, quantity, { [crushedAmber]: 6 }, { forceRootCraft: true });
        const tasks = [
            forTask('/items/super_cooking_tea', 7),
            forTask('/items/super_brewing_tea', 6),
            forTask('/items/super_alchemy_tea', 7),
        ];
        const legs = tasks.map((task) => task.children.find((child) => child.itemHrid === crushedAmber));

        expect(legs.map((leg) => leg.strategy)).toEqual(['craft', 'buy', 'craft']);
        expect(legs.map((leg) => leg.quantity)).toEqual([7, 6, 7]);
        expect(legs[0]).toMatchObject({ outputCount: 15, actionsNeeded: 1, thinMarketRerouted: true });
        expect(legs[2]).toMatchObject({ outputCount: 15, actionsNeeded: 1, thinMarketRerouted: true });

        const missing = collectMissingMaterials({ strategy: 'group', children: tasks }, [
            { itemHrid: crushedAmber, count: 14, itemLocationHrid: '/item_locations/inventory' },
        ]);
        expect(missing.some((line) => line.itemHrid === crushedAmber)).toBe(false);
        expect(missing.find((line) => line.itemHrid === amber)).toMatchObject({ missing: 1, required: 1 });
    });

    test('the same intermediate re-routes on a thin leg and stays buy on a fat one', () => {
        // A diamond: SET needs one BOOTS (6 leather) and one GLOVES (2 leather).
        // With 4 resting at the ask, the 6-need leg is thin and the 2-need leg is
        // not — proving the decision is per-leg and the memo is not poisoned.
        const GLOVES = '/items/leather_gloves';
        const SET = '/items/leather_set';
        game.itemDetails[GLOVES] = { name: 'Leather Gloves', isTradable: true };
        game.itemDetails[SET] = { name: 'Leather Set', isTradable: true };
        market.prices[GLOVES] = 999;
        market.prices[SET] = 999;
        game.initClientData.actionDetailMap['/actions/crafting/leather_gloves'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/hands',
            inputItems: [{ itemHrid: LEATHER, count: 2 }],
            outputItems: [{ itemHrid: GLOVES, count: 1 }],
        };
        game.initClientData.actionDetailMap['/actions/crafting/leather_set'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/set',
            inputItems: [
                { itemHrid: BOOTS, count: 1 },
                { itemHrid: GLOVES, count: 1 },
            ],
            outputItems: [{ itemHrid: SET, count: 1 }],
        };

        const p = plan(SET, 1, { [LEATHER]: 4 });
        const boots = p.children.find((c) => c.itemHrid === BOOTS);
        const gloves = p.children.find((c) => c.itemHrid === GLOVES);
        const bootsLeather = boots.children.find((c) => c.itemHrid === LEATHER);
        const glovesLeather = gloves.children.find((c) => c.itemHrid === LEATHER);
        expect(bootsLeather.strategy).toBe('craft'); // need 6 > 4 listed
        expect(glovesLeather.strategy).toBe('buy'); // need 2 ≤ 4 listed
    });

    test('a fat leg seen first memoises buy; a later thin leg still re-routes off the memo', () => {
        // Same diamond, but GLOVES (2 leather, fat) is listed BEFORE BOOTS (6
        // leather, thin), so leather is memoised 'buy' on the fat leg first. The
        // later thin leg must re-evaluate the cached buy against its own need and
        // craft — this drives the memoThinReroute recompute branch specifically,
        // the reverse order of the test above.
        const GLOVES = '/items/leather_gloves';
        const SET = '/items/leather_set';
        game.itemDetails[GLOVES] = { name: 'Leather Gloves', isTradable: true };
        game.itemDetails[SET] = { name: 'Leather Set', isTradable: true };
        market.prices[GLOVES] = 999;
        market.prices[SET] = 999;
        game.initClientData.actionDetailMap['/actions/crafting/leather_gloves'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/hands',
            inputItems: [{ itemHrid: LEATHER, count: 2 }],
            outputItems: [{ itemHrid: GLOVES, count: 1 }],
        };
        game.initClientData.actionDetailMap['/actions/crafting/leather_set'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/set',
            inputItems: [
                { itemHrid: GLOVES, count: 1 },
                { itemHrid: BOOTS, count: 1 },
            ],
            outputItems: [{ itemHrid: SET, count: 1 }],
        };

        const p = plan(SET, 1, { [LEATHER]: 4 });
        const boots = p.children.find((c) => c.itemHrid === BOOTS);
        const gloves = p.children.find((c) => c.itemHrid === GLOVES);
        const bootsLeather = boots.children.find((c) => c.itemHrid === LEATHER);
        const glovesLeather = gloves.children.find((c) => c.itemHrid === LEATHER);
        expect(glovesLeather.strategy).toBe('buy'); // seen first, need 2 ≤ 4 listed
        expect(glovesLeather.unitCost).toBe(20);
        expect(bootsLeather.strategy).toBe('craft'); // memo said buy, but need 6 > 4 → re-route
        expect(bootsLeather.unitCost).toBe(30);
        expect(bootsLeather.thinMarketRerouted).toBe(true);
    });

    test('no-processing keeps the thin processing buy — the mode wins over the re-route', () => {
        // Leather is a /material processing action; no-processing forbids crafting
        // it, so a thin ask cannot re-route it. The buy stands.
        const p = plan(BOOTS, 1, { [LEATHER]: 3 }, { skipProcessing: true });
        expect(p.children[0].strategy).toBe('buy');
        expect(p.children[0].thinMarketRerouted).toBeUndefined();
    });

    test('buy-raw-only crafts the intermediate regardless, so the re-route is moot', () => {
        const p = plan(BOOTS, 1, { [LEATHER]: 3 }, { buyRawOnly: true });
        expect(p.children[0].strategy).toBe('craft');
        expect(p.children[0].thinMarketRerouted).toBeUndefined(); // crafted by the mode, not the re-route
    });
});

describe('explicit no-Artisan material scenarios', () => {
    test('recalculates the root and recursive intermediates without changing default valuations', () => {
        buffs.artisanBonus = 0.5;
        const current = computeBestCraftingPlan(BOOTS, 3);
        const without = computeBestCraftingPlan(
            BOOTS,
            3,
            'ask',
            new Set(),
            new Map(),
            0,
            undefined,
            false,
            false,
            0,
            false,
            false,
            undefined,
            'no-artisan'
        );
        expect(current.totalCost).toBe(135);
        expect(without.totalCost).toBe(540);
        expect(without.children[0].quantity).toBe(18);
        expect(without.children[0].children[0].quantity).toBe(54);
        expect(computeBestCraftingPlan(BOOTS, 3).totalCost).toBe(135);
    });
});

describe('opt-in executable acquisition plans', () => {
    const executable = (hrid = BOOTS, thin = false) =>
        computeBestCraftingPlan(
            hrid,
            1,
            'ask',
            new Set(),
            new Map(),
            0,
            undefined,
            false,
            false,
            0,
            false,
            thin,
            () => 1,
            'current',
            true
        );
    test('buys a blocked intermediate while retaining an available parent craft', () => {
        game.blockedActions.add(game.initClientData.actionDetailMap['/actions/tailoring/rough_leather']);
        const plan = executable();
        expect(plan).toMatchObject({ strategy: 'craft', totalCost: 300 });
        expect(plan.children[0].strategy).toBe('buy');
        expect(computeBestCraftingPlan(BOOTS).totalCost).toBe(180);
    });
    test('thin-market routing does not override a known blocked recipe', () => {
        game.blockedActions.add(game.initClientData.actionDetailMap['/actions/tailoring/rough_leather']);
        expect(executable(BOOTS, true).children[0].strategy).toBe('buy');
    });
    test('an unpriced blocked intermediate never becomes free or an executable craft', () => {
        game.blockedActions.add(game.initClientData.actionDetailMap['/actions/tailoring/rough_leather']);
        delete market.prices[LEATHER];
        expect(executable(LEATHER)).toMatchObject({ strategy: 'buy', totalCost: Infinity });
        expect(executable()).toMatchObject({ strategy: 'buy', totalCost: 500 });
    });
});

test('a shared memo cannot mix valuation, executable and no-Artisan scenarios', () => {
    game.blockedActions.add(game.initClientData.actionDetailMap['/actions/tailoring/rough_leather']);
    buffs.artisanBonus = 0.5;
    const memo = new Map();
    const calculate = (variant, respect) =>
        computeBestCraftingPlan(
            BOOTS,
            1,
            'ask',
            new Set(),
            memo,
            0,
            undefined,
            false,
            false,
            0,
            false,
            false,
            undefined,
            variant,
            respect
        );
    expect(calculate('current', false).totalCost).toBe(45);
    expect(calculate('current', true).totalCost).toBe(150);
    expect(calculate('no-artisan', true).totalCost).toBe(300);
    expect(calculate('current', false).totalCost).toBe(45);
});

describe('the plan a shopping list follows', () => {
    const LEATHER_ACTION = () =>
        Object.values(game.initClientData.actionDetailMap).find((action) =>
            action.outputItems.some((output) => output.itemHrid === LEATHER)
        );
    const hold = (itemHrid, count, more) =>
        game.inventory.push({ itemHrid, count, itemLocationHrid: '/item_locations/inventory', ...more });
    const unsold = () => market.estimated.add(LEATHER);
    const queue = (actionHrid, maxCount) =>
        game.queue.push({ actionHrid, hasMaxCount: true, maxCount, currentCount: 0 });
    const TANNING = '/actions/tailoring/rough_leather';
    const OTHER = { type: '/action_types/tailoring', inputItems: [{ itemHrid: COWHIDE, count: 18 }], outputItems: [] };
    // A craft takes 5 seconds, 42 coins at this rate, so a leather costs 72 to craft and 50 to buy
    const DEAR = 30_000;
    // Each row: the leathers wanted, the gold rate, a setup, whether they are crafted, and the coins shown
    test.each([
        ['free time', 6, 0, () => {}, 'craft', 180],
        ['time that costs more than it saves', 6, DEAR, () => {}, 'buy', 300],
        ['that time, with the materials held', 6, DEAR, () => hold(COWHIDE, 18), 'craft', 180],
        ['that time, with most of them held', 6, DEAR, () => hold(COWHIDE, 15), 'craft', 180],
        ['that time, with copies held above +0', 6, DEAR, () => hold(COWHIDE, 18, { enhancementLevel: 1 }), 'buy', 300],
        [
            'that time, with the held materials queued for something else',
            6,
            DEAR,
            () => hold(COWHIDE, 18) && queue('/actions/other', 1),
            'buy',
            300,
        ],
        [
            'that time, with the held materials queued for this',
            6,
            DEAR,
            () => hold(COWHIDE, 18) && queue(TANNING, 6),
            'craft',
            180,
        ],
        [
            'that time, with that queued twice and materials for one',
            6,
            DEAR,
            () => hold(COWHIDE, 18) && queue(TANNING, 6) && queue(TANNING, 6),
            'buy',
            300,
        ],
        ['all of it bought as planned', 6, DEAR, () => hold(LEATHER, 6), 'buy', 300],
        ['all of it crafted as planned', 6, 0, () => hold(LEATHER, 6), 'craft', 180],
        ['part of it bought as planned', 6, DEAR, () => hold(LEATHER, 5), 'buy', 300],
        [
            'two to a craft: seven take four crafts',
            7,
            0,
            () => (LEATHER_ACTION().outputItems[0].count = 2),
            'craft',
            120,
        ],
        ['Artisan: 18.9 cowhides are bought as 19', 7, 0, () => (buffs.artisanBonus = 0.1), 'craft', 190],
        ['nobody selling any', 6, DEAR, unsold, 'craft', 180],
        ['nobody bidding, but some for sale', 6, DEAR, () => unsold() && market.listed.add(LEATHER), 'buy', 300],
        [
            'nobody selling any, and no level for it',
            6,
            DEAR,
            () => unsold() && game.blockedActions.add(LEATHER_ACTION()),
            'buy',
            300,
        ],
        ['an NPC shop that sells it', 6, DEAR, () => unsold() && (market.shopCosts[LEATHER] = 40), 'buy', 240],
        ['none wanted', 0, 0, () => {}, 'buy', 0],
    ])('%s', (_label, count, timeCostPerHour, setup, strategy, totalCost) => {
        game.initClientData.actionDetailMap['/actions/other'] = OTHER;
        setup();
        const [plan] = planListCrafts([[LEATHER, count]], { timeCostPerHour, accountForQueue: true });
        expect(plan).toMatchObject({ strategy, totalCost, quantity: count });
    });

    test('nothing can be bought: whatever can be started is crafted, at any gold rate', () => {
        const [plan] = planListCrafts([[LEATHER, 6]], { timeCostPerHour: DEAR, craftOnly: true });
        expect(plan).toMatchObject({ strategy: 'craft', totalCost: 180 });
    });

    const LOWER = '/items/plain_boots';
    const lowerBoots = () => {
        market.prices[LOWER] = 900;
        game.itemDetails[LOWER] = { name: 'Plain Boots', isTradable: true };
        game.initClientData.actionDetailMap['/actions/crafting/plain_boots'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/feet',
            inputItems: [{ itemHrid: LEATHER, count: 2 }],
            outputItems: [{ itemHrid: LOWER, count: 1 }],
        };
    };
    const nobodySells = () => {
        market.estimated.add(LEATHER);
    };

    // The roots are three leather and one lower piece, which is made of two more leather
    test.each([
        ['noProcessing buys the processed material and still crafts the lower piece', 'noProcessing', {}, 'buy craft'],
        ['lastOnly buys every material and the base', 'lastOnly', {}, 'buy buy'],
        ['an unknown choice is cheapest', 'someday', {}, 'craft craft'],
        ['an unpriced material stays unpriced', 'lastOnly', { setup: () => delete market.prices[LEATHER] }, 'buy buy'],
        ['what nobody sells is still crafted', 'lastOnly', { setup: nobodySells }, 'craft buy'],
        ['untradable with no shop is still crafted', 'noProcessing', { untradable: true }, 'craft craft'],
        ['Iron Cow ignores the choice', 'lastOnly', { craftOnly: true }, 'craft craft'],
    ])('%s', (_label, craftDepth, { setup, untradable, craftOnly }, strategies) => {
        lowerBoots();
        setup?.();
        if (untradable) game.itemDetails[LEATHER] = { name: 'Rough Leather', isTradable: false };
        const plans = planListCrafts(
            [
                [LEATHER, 3],
                [LOWER, 1],
            ],
            { craftDepth, craftOnly, baseOf: '/actions/crafting/leather_boots' }
        );
        expect(plans.map((plan) => plan.strategy).join(' ')).toBe(strategies);
        if (!untradable && !(LEATHER in market.prices)) expect(plans[0].buyPrice).toBeNull();
    });

    test('an item two materials need is made one way for both', () => {
        const plans = planListCrafts([
            [BOOTS, 1],
            [LEATHER, 2],
        ]);
        expect(plans[0].children[0].strategy).toBe(plans[1].strategy);
        expect(plans.map((plan) => plan.totalCost)).toEqual([180, 60]);
    });
});
