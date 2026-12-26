/** @vitest-environment happy-dom
 *
 * Gourmet in the best crafting plan. The tea parser, the action context and the planner are the real ones, and the
 * tea has the game's own shape (flatBoost 0.12, usable in cooking and brewing), so a missing export or a wrong
 * scale cannot read as "no tea".
 *
 * Tests named "guard" pin what Gourmet must NOT change. The single-step ones hold on the old code too; the
 * quantity ones also check that the cost fell, so they fail there. Every game recipe Gourmet touches yields 1, so the stack recipe here is a fixture only.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { attachTalismanBonuses } from '../../utils/talisman-bonuses.js';

const game = vi.hoisted(() => ({
    data: null,
    drinks: {},
    equipment: new Map(),
    inventory: [],
    personal: {},
    prices: {},
    settings: {},
    listeners: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] ?? null,
        getActionDetails: (hrid) => game.data.actionDetailMap[hrid] ?? null,
        getEquipment: () => game.equipment,
        getActionDrinkSlots: (type) => game.drinks[type] ?? [],
        getInventory: () => game.inventory,
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'charA',
        getPersonalBuffFlatBoost: (type, buff) => game.personal[type]?.[buff] ?? 0,
        getSkills: () => [],
        on: (event, handler) => (game.listeners[event] ||= new Set()).add(handler),
        off: (event, handler) => game.listeners[event]?.delete(handler),
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getSnapshotForSkill: () => null, getSnapshotDrinksForSkill: () => null },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key],
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        getPricingModeDisplayLabel: (mode) => mode,
        getPricingModeLabel: (mode) => mode,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => game.prices[hrid] ?? null,
    getItemPriceInfo: (hrid) => ({ price: game.prices[hrid] ?? null, source: 'book', estimated: false }),
    formatPrice: (value) => String(Math.round(value)),
}));
vi.mock('../../utils/game-lookups.js', () => ({ getShopCoinOnlyCost: () => 0, getShopCoinCost: () => 0 }));
vi.mock('../../utils/action-calculator.js', () => ({
    // `game.doubledEfficiency` is what an Invigorated craft's doubled drinks give instead of none
    calculateActionStats: (action, options) => ({
        actionTime: 36,
        // With no outcome named, the mix of the two, as the real one weighs them (the tests' chance is a half)
        totalEfficiency:
            (game.doubledEfficiency || 0) * ({ normal: 0, doubled: 1 }[options.actionContext?.drinkOutcome] ?? 0.5),
    }),
}));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: () => null,
}));
vi.mock('../../utils/drink-calculator.js', () => ({ artisanTeaShortfall: () => [] }));
vi.mock('../../utils/material-calculator.js', () => ({ calculateMaterialRequirements: () => [] }));
vi.mock('../actions/missing-materials-button.js', () => ({
    openMaterialsList: vi.fn(),
    openBillOwner: () => null,
    onBillClosed: () => () => {},
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: (panel) => panel.querySelector('input'),
    attachInputListeners: () => () => {},
    performInitialUpdate: (input, callback) => callback(input.value),
    onActionPanelsRefresh: () => () => {},
    onDetailPanel: () => () => {},
    resolveDetailPanel: () => ({
        actionHrid: '/actions/brewing/tea',
        actionDetails: game.data.actionDetailMap['/actions/brewing/tea'],
    }),
}));

const { computeBestCraftingPlan, collectMissingMaterials } = await import('./crafting-plan-calculator.js');
const { describeCraft, describeDirectCraft } = await import('./craft-arbitrage-adapter.js');
const { buildWalkSteps } = await import('./crafting-plan-walk.js');
const { buildPlanUI } = await import('./crafting-plan-display.js');
const costSummary = await import('../actions/cost-summary.js');

const BREWING = '/action_types/brewing';
const COOKING = '/action_types/cooking';
const CRAFTING = '/action_types/crafting';
const TEA_SLOT = [{ itemHrid: '/items/gourmet_tea' }];

const plan = (item, quantity = 1, options = {}) =>
    computeBestCraftingPlan(
        `/items/${item}`,
        quantity,
        'ask',
        new Set(),
        options.memo ?? new Map(),
        0,
        undefined,
        options.rawOnly ?? false,
        options.forceRoot ?? false,
        options.timeCost ?? 0
    );

/** Everything a player would act on: what is bought and crafted, at every node */
const amounts = (node) => ({
    item: node.itemHrid,
    strategy: node.strategy,
    quantity: node.quantity,
    actions: node.actionsNeeded,
    children: node.children.map(amounts),
});

beforeEach(() => {
    game.doubledEfficiency = 0;
    const action = (type, output, inputs, extra = {}) => ({
        type,
        levelRequirement: { skillHrid: type.replace('action_types', 'skills'), level: 1 },
        inputItems: Object.entries(inputs).map(([item, count]) => ({ itemHrid: `/items/${item}`, count })),
        outputItems: [{ itemHrid: `/items/${output}`, count: extra.count ?? 1 }],
        ...(extra.upgrade ? { upgradeItemHrid: `/items/${extra.upgrade}` } : {}),
    });
    const items = Object.fromEntries(
        ['leaf', 'log', 'berry', 'tea', 'super_tea', 'crate', 'box', 'cake', 'stew', 'stack_tea'].map((name) => [
            `/items/${name}`,
            { name, isTradable: true },
        ])
    );
    items['/items/gourmet_tea'] = {
        name: 'Gourmet Tea',
        isTradable: true,
        consumableDetail: {
            usableInActionTypeMap: { [BREWING]: true, [COOKING]: true },
            buffs: [{ typeHrid: '/buff_types/gourmet', ratioBoost: 0, flatBoost: 0.12, flatBoostLevelBonus: 0 }],
        },
    };
    items['/items/pouch'] = { name: 'Pouch', equipmentDetail: { noncombatStats: { drinkConcentration: 0.1 } } };
    game.data = {
        itemDetailMap: items,
        actionDetailMap: {
            '/actions/brewing/tea': action(BREWING, 'tea', { leaf: 10 }),
            '/actions/brewing/super_tea': action(BREWING, 'super_tea', { berry: 5 }, { upgrade: 'tea' }),
            // The same intermediate under two parents: directly and through super_tea
            '/actions/brewing/crate': action(BREWING, 'crate', { super_tea: 3, tea: 7, box: 1 }),
            '/actions/crafting/box': action(CRAFTING, 'box', { log: 10 }),
            '/actions/cooking/cake': action(COOKING, 'cake', { berry: 10 }),
            '/actions/cooking/stew': action(COOKING, 'stew', { cake: 2, tea: 2 }),
            '/actions/brewing/stack_tea': action(BREWING, 'stack_tea', { leaf: 30 }, { count: 3 }),
        },
    };
    game.drinks = {};
    game.equipment = new Map();
    game.inventory = [{ itemHrid: '/items/gourmet_tea', count: 100 }];
    game.personal = {};
    game.settings = {};
    game.listeners = {};
    game.prices = {
        '/items/leaf': 100,
        '/items/log': 100,
        '/items/berry': 100,
        '/items/tea': 5000,
        '/items/super_tea': 9000,
        '/items/crate': 90000,
        '/items/box': 5000,
        '/items/cake': 5000,
        '/items/stew': 50000,
        '/items/stack_tea': 5000,
    };
});

describe('what an item costs', () => {
    test('the tea in the skill own slots lowers the average cost, with Drink Concentration', () => {
        expect(plan('tea').unitCost).toBe(1000);

        game.drinks[BREWING] = TEA_SLOT;
        expect(plan('tea')).toMatchObject({ gourmetCounted: true, quantity: 1, actionsNeeded: 1 });
        expect(plan('tea').unitCost).toBeCloseTo(1000 / 1.12, 6);
        expect(plan('tea', 50).totalCost).toBeCloseTo(50_000 / 1.12, 4);

        game.equipment = new Map([['/item_locations/pouch', { itemHrid: '/items/pouch', enhancementLevel: 0 }]]);
        expect(plan('tea').unitCost).toBeCloseTo(1000 / (1 + 0.12 * 1.1), 6);
    });

    test('guard: the tea in another skill slots, or slotted with none left, counts for nothing', () => {
        game.drinks[COOKING] = TEA_SLOT;
        expect(plan('tea').unitCost).toBe(1000);
        expect(plan('tea').gourmetCounted).toBeUndefined();

        game.drinks[BREWING] = TEA_SLOT;
        game.inventory = [];
        expect(plan('tea').unitCost).toBe(1000);
    });

    test('guard: a step that is not cooking or brewing keeps its cost', () => {
        game.drinks = { [BREWING]: TEA_SLOT, [COOKING]: TEA_SLOT };
        // The game grants the seal's buff to cooking and brewing only
        game.personal = {
            [BREWING]: { '/buff_types/gourmet': 0.16 },
            [COOKING]: { '/buff_types/gourmet': 0.16 },
        };
        expect(plan('box').unitCost).toBe(1000);
        expect(plan('box').gourmetCounted).toBeUndefined();
    });

    test('a Seal of Gourmet and a talisman count without the tea', () => {
        game.personal[BREWING] = { '/buff_types/gourmet': 0.16 };
        expect(plan('tea').unitCost).toBeCloseTo(1000 / 1.16, 6);

        game.personal = {};
        game.equipment = attachTalismanBonuses(new Map(), {
            noncombat: {},
            buffs: { '/buff_types/gourmet': 0.025 },
            combat: {},
        });
        expect(plan('tea').unitCost).toBeCloseTo(1000 / 1.025, 6);
    });

    test('Invigoration doubles the tea with its chance', () => {
        game.drinks[BREWING] = TEA_SLOT;
        game.equipment = attachTalismanBonuses(new Map(), {
            noncombat: { invigoration: 0.5 },
            buffs: {},
            combat: {},
        });
        expect(plan('tea').unitCost).toBeCloseTo(1000 / 1.18, 6);
    });

    test('nested steps of different skills: each counts its own slots only', () => {
        game.drinks[BREWING] = TEA_SLOT;
        // stew (cooking, no tea) = 2 cake (cooking, no tea) + 2 tea (brewing, tea)
        const brewed = plan('stew');
        expect(brewed.unitCost).toBeCloseTo(2 * 1000 + (2 * 1000) / 1.12, 6);
        expect(brewed.gourmetBonus).toBeUndefined();
        expect(brewed.gourmetCounted).toBe(true);

        game.drinks[COOKING] = TEA_SLOT;
        expect(plan('stew').unitCost).toBeCloseTo((2 * 1000 + 2 * 1000) / 1.12 / 1.12, 6);
    });

    test('guard: a step that buys the item Gourmet would have made does not say it counted the tea', () => {
        game.drinks[BREWING] = TEA_SLOT;
        game.prices['/items/tea'] = 500;
        const stew = plan('stew');
        expect(stew.children.find((child) => child.itemHrid === '/items/tea').strategy).toBe('buy');
        expect(stew.gourmetCounted).toBeUndefined();
    });

    test('a recipe that yields a stack', () => {
        game.drinks[BREWING] = TEA_SLOT;
        const stack = plan('stack_tea', 4);
        expect(stack.unitCost).toBeCloseTo(1000 / 1.12, 6);
        expect(stack.actionsNeeded).toBe(2);
        expect(stack.children[0].quantity).toBe(60);
    });

    test('the time cost is shared by the free copies too', () => {
        game.drinks[BREWING] = TEA_SLOT;
        // 36 s at 100,000 an hour = 1,000 a craft
        expect(plan('tea', 1, { timeCost: 100_000 }).unitCost).toBeCloseTo(2000 / 1.12, 6);
    });

    test('buy or craft follows the figure shown', () => {
        game.prices['/items/tea'] = 950;
        expect(plan('tea').strategy).toBe('buy');

        game.drinks[BREWING] = TEA_SLOT;
        const crafted = plan('tea');
        expect(crafted.strategy).toBe('craft');
        expect(crafted.unitCost).toBe(crafted.craftCost);
        expect(crafted.craftCost).toBeLessThan(crafted.buyPrice);

        game.prices['/items/tea'] = 890;
        const bought = plan('tea');
        expect(bought.strategy).toBe('buy');
        expect(bought.craftCost).toBeGreaterThan(bought.buyPrice);
        expect(bought.craftCost).toBeCloseTo(1000 / 1.12, 6);
    });
});

describe('guard: what to buy and craft never relies on a free copy', () => {
    test.each([
        ['crate', 1],
        ['crate', 7],
        ['stack_tea', 10],
        ['stew', 3],
    ])('%s x%i needs the same amounts with and without the tea', (item, quantity) => {
        const without = plan(item, quantity, { rawOnly: true });
        game.drinks = { [BREWING]: TEA_SLOT, [COOKING]: TEA_SLOT };
        const counted = plan(item, quantity, { rawOnly: true });

        expect(counted.totalCost).toBeLessThan(without.totalCost);
        expect(amounts(counted)).toEqual(amounts(without));
        expect(collectMissingMaterials(counted, game.inventory)).toEqual(
            collectMissingMaterials(without, game.inventory)
        );
        expect(buildWalkSteps(counted)).toEqual(buildWalkSteps(without));
    });

    test('an intermediate read back from the memo is sized and costed as the first one was', () => {
        game.drinks[BREWING] = TEA_SLOT;
        const memo = new Map();
        plan('tea', 1, { memo });
        const again = plan('tea', 21, { memo });
        const fresh = plan('tea', 21);
        expect(amounts(again)).toEqual(amounts(fresh));
        expect(again.unitCost).toBe(fresh.unitCost);
        expect(again.gourmetBonus).toBe(fresh.gourmetBonus);
        expect(again.gourmetCounted).toBe(true);
    });
});

describe('describeCraft', () => {
    test('cost, inputs, actions and time per unit are the same average, so the inputs add up to the cost', () => {
        game.drinks[BREWING] = TEA_SLOT;
        const crafted = describeCraft('/items/tea');
        expect(crafted.unitCost).toBeCloseTo(1000 / 1.12, 6);
        expect(crafted.inputs[0].quantityPerUnit * 100).toBeCloseTo(crafted.unitCost, 6);
        expect(crafted.actionsNeeded).toBeCloseTo(1 / 1.12, 10);
        expect(crafted.secondsPerUnit).toBeCloseTo(36 / 1.12, 10);

        const direct = describeDirectCraft('/items/super_tea', { getMaterialPrice: () => 100 });
        expect(direct.unitCost).toBeCloseTo(600 / 1.12, 6);
        expect(direct.inputs.map((input) => input.quantityPerUnit)).toEqual([
            expect.closeTo(5 / 1.12, 10),
            expect.closeTo(1 / 1.12, 10),
        ]);
    });
});

describe('the plan panel', () => {
    const panelWith = (count) => {
        const panel = document.createElement('div');
        panel.innerHTML = `<input value="${count}">`;
        return panel;
    };
    const drawn = (action, count) => buildPlanUI(`/actions/${action}`, undefined, true, panelWith(count));

    test('seconds per unit average the items each outcome makes, not the two bonuses apart', () => {
        game.drinks[BREWING] = TEA_SLOT;
        game.equipment = attachTalismanBonuses(new Map(), {
            noncombat: { invigoration: 0.5 },
            buffs: {},
            combat: {},
        });
        game.doubledEfficiency = 100;

        // Half the crafts: 1.12 items each at 36 s. The other half: twice as efficient and 1.24 items.
        const itemsPerSecond = (0.5 * 1.12 + 0.5 * 2 * 1.24) / 36;
        expect(describeCraft('/items/tea').secondsPerUnit).toBeCloseTo(1 / itemsPerSecond, 6);

        // The plan panel's saving per hour divides by the same time: 100 items at that rate
        game.prices['/items/tea'] = 2000;
        const saved = 100 * 2000 - (100 * 1000) / 1.18;
        const perHour = saved / (100 / itemsPerSecond / 3600);
        expect(drawn('brewing/tea', 100).textContent).toContain(
            `Per hour of crafting${(perHour / 1000).toFixed(1)}K/hr`
        );
    });

    test('says the tea was counted, and the shopping list still buys the full amount', () => {
        expect(drawn('brewing/tea', 100).querySelector('.mwi-crafting-plan-gourmet')).toBeNull();

        game.drinks[BREWING] = TEA_SLOT;
        const section = drawn('brewing/tea', 100);
        expect(section.querySelector('.mwi-crafting-plan-gourmet').textContent).toContain(
            'Amounts to buy and craft do not rely on them'
        );
        expect(section.textContent).toContain('Craft cost: 893');
        expect(section.textContent).toContain('leaf x1,000');
        expect(section.textContent).toContain('Total still to buy100,000');
        expect(section.textContent).toContain('Craft it yourself89,286');
    });

    test('says so when buying still wins, without a word about amounts', () => {
        game.drinks[BREWING] = TEA_SLOT;
        game.prices['/items/tea'] = 500;
        const note = drawn('brewing/tea', 1).querySelector('.mwi-crafting-plan-gourmet').textContent;
        expect(note).toContain('counts Gourmet');
        expect(note).not.toContain('Amounts');
    });

    test('the saving per hour counts every item an hour of crafting makes', () => {
        game.prices['/items/tea'] = 2000;
        // 100 crafts an hour at 1,000 each, sold back at 2,000: 100 x 1,000 saved
        expect(drawn('brewing/tea', 100).textContent).toContain('Per hour of crafting100.0K/hr');

        // With the tea the same hour makes 112: 112 x 2,000 - 100 x 1,000
        game.drinks[BREWING] = TEA_SLOT;
        const text = drawn('brewing/tea', 100).textContent;
        expect(text).toContain('Per hour of crafting124.0K/hr');
        // The crafting itself is not shortened by a chance
        expect(text).toContain('Total craft time1h');
    });

    test('an intermediate step free copies shorten the average hour too', () => {
        game.drinks[BREWING] = TEA_SLOT;
        game.prices['/items/stew'] = 10_000;
        // 1 stew = 1 craft + 2 cakes + 2 / 1.12 teas on average, 36 s each
        const hours = ((3 + 2 / 1.12) * 36) / 3600;
        const perHour = (10_000 - (2000 + 2000 / 1.12)) / hours;
        expect(drawn('cooking/stew', 10).textContent).toContain(
            `Per hour of crafting${(perHour / 1000).toFixed(1)}K/hr`
        );
    });
});

describe('Cost Summary', () => {
    afterEach(() => {
        costSummary.cleanup();
        document.body.innerHTML = '';
    });

    test('names the tea on the plan line, and redraws when the drinks change', async () => {
        game.settings.actions_costSummary = true;
        document.body.innerHTML = '<div class="SkillActionDetail_skillActionDetail__x"><input value="100"></div>';
        costSummary.initialize();
        const text = () => document.querySelector('#mwi-cost-summary').textContent;
        expect(text()).toContain('Best crafting plan100000');

        game.drinks[BREWING] = TEA_SLOT;
        for (const handler of game.listeners.consumables_updated) handler();
        await Promise.resolve();
        expect(text()).toContain('Best crafting plan (Gourmet)89286');

        game.drinks = {};
        for (const handler of game.listeners.buffs_updated) handler();
        await Promise.resolve();
        expect(text()).toContain('Best crafting plan100000');

        costSummary.cleanup();
        expect(game.listeners.consumables_updated.size).toBe(0);
        expect(game.listeners.buffs_updated.size).toBe(0);
    });
});

describe('Invigoration times on the hard shapes', () => {
    const invigorated = () => {
        game.drinks[BREWING] = TEA_SLOT;
        game.equipment = attachTalismanBonuses(new Map(), {
            noncombat: { invigoration: 0.5 },
            buffs: {},
            combat: {},
        });
        game.doubledEfficiency = 100;
    };
    const itemsPerSecond = (0.5 * 1.12 + 0.5 * 2 * 1.24) / 36;

    test('the same intermediate under two parents keeps one time per unit', () => {
        invigorated();
        plan('crate');
        expect(describeCraft('/items/tea').secondsPerUnit).toBeCloseTo(1 / itemsPerSecond, 6);
        expect(describeCraft('/items/super_tea').secondsPerUnit).toBeCloseTo(1 / itemsPerSecond, 6);
    });

    test('an unpriced ingredient still refuses the item rather than timing a free one', () => {
        invigorated();
        delete game.prices['/items/leaf'];
        expect(describeCraft('/items/tea')).toBeNull();
    });
});
