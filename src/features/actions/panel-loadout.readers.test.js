/**
 * Every figure on the action panel reads the loadout picked there, and follows a pick made after it was drawn.
 *
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const ACTION = '/actions/cooking/pie';
const COOKING = '/action_types/cooking';
const TEA = '/items/artisan_tea';

const game = vi.hoisted(() => ({
    pick: 0,
    walks: 0,
    noPicker: false,
    gone: false,
    inventory: [],
    plan: null,
    shortfall: null,
    actions: {},
}));

vi.mock('../../core/data-manager.js', () => {
    const details = {
        name: 'Pie',
        type: '/action_types/cooking',
        inputItems: [{ itemHrid: '/items/log', count: 4 }],
        outputItems: [{ itemHrid: '/items/pie', count: 1 }],
        experienceGain: { skillHrid: '/skills/cooking', value: 10 },
    };
    return {
        default: {
            getActionDetails: () => details,
            getItemDetails: (hrid) => ({ name: hrid, isTradable: true }),
            getInventory: () => game.inventory,
            getInitClientData: () => ({
                itemDetailMap: {
                    '/items/log': { name: 'Log', isTradable: true },
                    '/items/pie': { name: 'Pie', isTradable: true },
                },
                actionDetailMap: { '/actions/cooking/pie': details, ...game.actions },
            }),
            getEquipment: () => new Map(),
            getActionDrinkSlots: () => [],
            getCurrentActions: () => [],
            getSkills: () => [],
            getCurrentCharacterId: () => 1,
            getBuffStateVersion: () => 1,
            getSlottedTalismans: () => [],
            getCharacterTalismans: () => [],
            characterData: {},
            on: () => {},
            off: () => {},
        },
    };
});
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) =>
            [
                'loadoutSnapshot',
                'actions_costSummary',
                'actionPanel_outputTotals',
                'actions_budgetCalculator',
                'actionPanel_bestCraftingPlan',
                'requiredMaterials',
                'actions_missingMaterialsButton',
            ].includes(key),
        getSettingValue: (_key, fallback) => fallback,
        getPricingModeLabel: () => 'Hybrid',
        getPricingModeDisplayLabel: () => 'Hybrid',
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
        COLOR_TEXT_SECONDARY: '#888',
    },
}));
const store = vi.hoisted(() => {
    const saved = {
        id: 7,
        name: 'Fast',
        equipment: [{ itemLocationHrid: '/item_locations/head', itemHrid: '/items/hat' }],
        drinks: [{ itemHrid: '/items/artisan_tea' }],
    };
    return {
        getAllSnapshots: () => [saved],
        getSnapshotById: (id) => (id === 7 && !game.gone ? saved : null),
        equipmentMapOf: () => new Map([['/item_locations/head', saved.equipment[0]]]),
        getSnapshotForSkill: () => null,
        getSnapshotDrinksForSkill: () => null,
        findSnapshotForSkill: () => null,
        getSnapshotInfoForSkill: () => null,
        onUpdate: () => {},
        offUpdate: () => {},
    };
});
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutSnapshot: () => store,
}));
vi.mock('./panel-loadout-picker.js', () => ({
    // As the real reader remembers a search: a miss stays until its entry is deleted
    readPanelLoadoutChoice: (panel, found) => {
        const last = found.get(panel);
        if (last && !last.path) return null;
        if (!last) game.walks += 1;
        found.set(panel, game.noPicker ? {} : { path: [] });
        return game.noPicker ? null : { id: game.pick };
    },
}));
vi.mock('../../utils/artisan-bonus.js', () => ({ artisanBonusFor: ({ drinks }) => (drinks.length ? 0.5 : 0) }));
vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: (_skill, _type, context) => ({
        totalMultiplier: context?.drinks?.length ? 3 : 1,
    }),
}));
vi.mock('../../utils/action-panel-helper.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveDetailPanel: () => ({
        actionHrid: '/actions/cooking/pie',
        actionDetails: { type: '/action_types/cooking', inputItems: [{ itemHrid: '/items/log', count: 4 }] },
    }),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => () => {},
    getItemPrice: () => 100,
    getItemPriceInfo: () => ({ price: 100, source: 'book', estimated: false }),
    formatPrice: (value) => `$${value}`,
}));
vi.mock('../crafting-plan/crafting-plan-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    computeBestCraftingPlan: () => game.plan,
}));
vi.mock('../../utils/craft-start-eligibility.js', async (importOriginal) => ({
    ...(await importOriginal()),
    craftPlanEligibility: () => ({ status: 'ready', message: '' }),
}));
vi.mock('../../utils/drink-calculator.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        artisanTeaShortfall: (...args) => (game.shortfall ?? original.artisanTeaShortfall)(...args),
    };
});
vi.mock('../../utils/action-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateActionStats: (_details, options) => ({
        actionTime: options.equipment?.size ? 6 : 12,
        totalEfficiency: 0,
    }),
}));
vi.mock('../../utils/experience-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateExpPerHour: () => null,
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: 100 }), on: () => () => {} } }));

const { pickedPanelContext, underPanelPick, watchPanelLoadout } = await import('./panel-loadout-context.js');
const { default: outputTotals } = await import('./output-totals.js');
const costSummary = await import('./cost-summary.js');
const { default: budgetCalculator } = await import('./budget-calculator.js');
const { default: requiredMaterials } = await import('./required-materials.js');
const { default: craftingPlan } = await import('../crafting-plan/crafting-plan-display.js');
const missingMaterials = await import('./missing-materials-button.js');
const { resolveActionContext } = await import('../../utils/action-context.js');
const { calculateMaterialRequirements } = await import('../../utils/material-calculator.js');

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function buildPanel(count = '10') {
    const panel = document.createElement('div');
    panel.className = 'SkillActionDetail_skillActionDetail__x';
    panel.innerHTML = `
        <div class="SkillActionDetail_expGain__x">10</div>
        <div class="SkillActionDetail_itemRequirements__x"></div>
        <div class="SkillActionDetail_dropTable__x"></div>
        <div class="maxActionCountInput"><input value="${count}"></div>`;
    document.body.appendChild(panel);
    return panel;
}

const poke = async (panel, pick) => {
    game.pick = pick;
    panel.appendChild(document.createElement('i'));
    await settle();
};

beforeEach(() => {
    document.body.innerHTML = '';
    Object.assign(game, { pick: 0, walks: 0, noPicker: false, gone: false });
    game.inventory = [{ itemHrid: TEA, count: 5, itemLocationHrid: '/item_locations/inventory' }];
});

afterEach(() => {
    outputTotals.disable();
    costSummary.cleanup();
    budgetCalculator.disable();
    requiredMaterials.disable();
    craftingPlan.disable();
    document.getElementById('mwi-budget-modal-overlay')?.remove();
});

describe('figures drawn on the panel follow a pick made after they were drawn', () => {
    test('output totals XP', async () => {
        const panel = buildPanel();
        outputTotals.initialize();
        const total = () => panel.querySelector('.SkillActionDetail_expGain__x.mwi-output-total').textContent;
        expect(total()).toBe('100.0');
        await poke(panel, 7);
        expect(total()).toBe('300.0');
    });

    test('cost summary direct cost', async () => {
        const panel = buildPanel();
        costSummary.initialize();
        expect(panel.textContent).toContain('Direct recipe cost$4000');
        await poke(panel, 7);
        expect(panel.textContent).toContain('Direct recipe cost$2000');
    });
});

describe('the other sections drawn on the panel', () => {
    test('the budget calculator counts with the pick in the box at the press', async () => {
        const panel = buildPanel('');
        budgetCalculator._processPanel({
            panel,
            actionHrid: ACTION,
            actionDetails: { type: COOKING, inputItems: [{ itemHrid: '/items/log', count: 4 }] },
        });
        const [budget] = panel.querySelectorAll('#mwi-budget-calculator input');
        const press = panel.querySelector('#mwi-budget-calculator button');
        const count = () => panel.querySelector('.maxActionCountInput input').value;
        budget.value = '8000';
        press.click();
        expect(count()).toBe('20');
        game.pick = 7;
        press.click();
        expect(count()).toBe('40');
    });

    test('required materials', async () => {
        const panel = buildPanel();
        panel.querySelector('[class*="itemRequirements"]').innerHTML =
            '<span class="SkillActionDetail_inputCount__x">/ 4</span><div class="Item_itemContainer__x"></div>';
        const draw = vi.spyOn(requiredMaterials, 'updateRequiredMaterials');
        requiredMaterials.initialize();
        draw.mockClear();
        await poke(panel, 7);
        expect(draw).toHaveBeenCalledTimes(1);
        draw.mockRestore();
    });

    test('the missing materials button', async () => {
        game.inventory = [...game.inventory, { itemHrid: '/items/log', count: 30 }];
        const panel = buildPanel();
        missingMaterials.initialize();
        const button = () => panel.querySelector('#mwi-missing-mats-button');
        expect(button().title).toContain('×10');
        await poke(panel, 7);
        expect(button().title).not.toContain('×10');
        missingMaterials.cleanup();
    });

    test('crafting plan step times', async () => {
        game.plan = {
            itemHrid: '/items/pie',
            strategy: 'craft',
            actionHrid: ACTION,
            quantity: 10,
            actionsNeeded: 10,
            outputCount: 1,
            unitCost: 1,
            totalCost: 10,
            buyPrice: null,
            craftCost: 10,
            children: [],
        };
        game.plan = { ...game.plan, children: [{ ...game.plan, itemHrid: '/items/dough' }] };
        const panel = buildPanel();
        craftingPlan.initialize();
        const plan = () => panel.textContent.replace(/\s+/g, ' ');
        expect(plan()).toContain('(2m 00s)');
        await poke(panel, 7);
        expect(plan()).toContain('(1m 00s)');
        expect(plan()).not.toContain('(2m 00s)');
    });
});

describe('the crafting plan’s Artisan Tea warning', () => {
    test('is about the tea the picked loadout drinks, for the panel’s own skill only', async () => {
        const step = (itemHrid, actionHrid) => ({
            itemHrid,
            strategy: 'craft',
            actionHrid,
            quantity: 10,
            actionsNeeded: 10,
            outputCount: 1,
            unitCost: 1,
            totalCost: 10,
            buyPrice: null,
            craftCost: 10,
            children: [],
        });
        game.plan = { ...step('/items/pie', ACTION), children: [step('/items/tea_cup', '/actions/brewing/cup')] };
        game.actions = { '/actions/brewing/cup': { type: '/action_types/brewing' } };
        const asked = [];
        game.shortfall = (...args) => {
            asked.push(args);
            return [];
        };
        const panel = buildPanel();
        craftingPlan.initialize();
        const read = () => Object.fromEntries(asked.splice(0).map(([hrid, , id]) => [hrid, id]));
        expect(read()).toEqual({ [ACTION]: 0, '/actions/brewing/cup': null });
        await poke(panel, 7);
        expect(read()).toEqual({ [ACTION]: 7, '/actions/brewing/cup': null });
        game.gone = true;
        await poke(panel, 0);
        await poke(panel, 7);
        expect(read()[ACTION]).toBeNull();
        Object.assign(game, { shortfall: null, actions: {} });
    });
});

describe('calculators under a panel read its pick', () => {
    test('the context, the artisan reduction and nothing outside the draw', () => {
        const panel = buildPanel();
        game.pick = 7;
        const read = () => ({
            teas: resolveActionContext(COOKING).drinks.length,
            logs: calculateMaterialRequirements(ACTION, 10, false)[0].required,
            other: resolveActionContext('/action_types/brewing').drinks.length,
        });
        expect(underPanelPick(panel, COOKING, read)).toEqual({ teas: 1, logs: 20, other: 0 });
        expect(read()).toEqual({ teas: 0, logs: 40, other: 0 });
    });

    test('a picked loadout that was deleted is not followed, so the figures and the label agree', () => {
        const panel = buildPanel();
        game.pick = 7;
        game.gone = true;
        expect(pickedPanelContext(panel, COOKING)).toBeNull();
    });
});

describe('a panel with no readable picker', () => {
    afterEach(() => vi.useRealTimers());

    test('is searched once per batch of added nodes, however many follow it', async () => {
        // The check runs on a timer: driven by hand, a slow machine cannot merge two batches or leave one waiting
        vi.useFakeTimers();
        const flush = () => vi.advanceTimersByTimeAsync(20);
        const panel = buildPanel();
        game.noPicker = true;
        const stops = [1, 2, 3, 4].map(() => watchPanelLoadout(panel, () => {}));
        game.walks = 0;
        for (let i = 0; i < 10; i++) {
            panel.appendChild(document.createElement('i'));
            await flush();
        }
        expect(game.walks).toBe(10);
        panel.querySelector('input').parentNode.appendChild(document.createTextNode('x'));
        await flush();
        game.walks = 0;
        panel.querySelector('i').remove();
        await flush();
        expect(game.walks).toBe(0);
        stops.forEach((stop) => stop());
    });
});
