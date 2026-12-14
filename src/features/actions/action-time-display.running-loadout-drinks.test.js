/**
 * The running action's items/hr reads the gathering tea and Gourmet bonuses from the drinks of
 * the loadout the action was queued under, the same context as its speed, efficiency and Artisan
 * figures. It used to read the slotted (worn) drinks straight off the character, so a loadout
 * without the tea still counted it, and a slotted tea with no stock left still counted too.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const GATHERING_TEA = '/items/gathering_tea';
const GOURMET_TEA = '/items/gourmet_tea';

const game = vi.hoisted(() => ({
    action: null,
    details: null,
    wornDrinks: [],
    loadoutDrinks: [],
    calls: [],
    loadoutAsks: [],
    handlers: {},
    personal: {},
    efficiency: 0,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => ({ hrid, name: hrid }),
        getInventory: () => [],
        getInitClientData: () => ({ itemDetailMap: {} }),
        getActionDrinkSlots: () => game.wornDrinks,
        getActionDetails: () => game.details,
        getCurrentActions: () => [game.action],
        getEquipment: () => new Map(),
        getSkills: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getIsCharacterSwitching: () => false,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: (type, buffType) => game.personal[buffType] || 0,
        on: (event, handler) => {
            game.handlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.handlers[event] === handler) delete game.handlers[event];
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        characterSettingsLoaded: true,
        getSetting: (key) => key === 'actionBar_showActionsPerHour',
        getSettingValue: (key, fallback) => (key === 'actionBar_showTimeRemaining' ? 'none' : fallback),
    },
}));

vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: (details, options) => {
        game.calls.push(options.actionContext);
        return { actionTime: 3.6, totalEfficiency: game.efficiency };
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: game.wornDrinks }),
    resolveLoadoutContext: (type, id, options) => {
        game.loadoutAsks.push({ id, running: Boolean(options?.running) });
        return { equipment: new Map(), drinks: game.loadoutDrinks };
    },
}));
vi.mock('../../utils/tea-parser.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getDrinkConcentration: () => 0,
    parseGatheringBonus: (drinks) => ((drinks || []).some((d) => d.itemHrid === GATHERING_TEA) ? 1 : 0),
    parseGourmetBonus: (drinks) => ((drinks || []).some((d) => d.itemHrid === GOURMET_TEA) ? 1 : 0),
}));
vi.mock('../../utils/community-buffs.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getCommunityGatheringQuantity: () => 0,
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/tooltip-observer.js', () => ({
    default: { register: () => () => {}, onTooltip: () => () => {} },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculateProfit: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: { calculate: async () => null } }));

const actionTimeDisplay = (await import('./action-time-display.js')).default;

const FORAGE = {
    hrid: '/actions/foraging/egg',
    name: 'Egg',
    type: '/action_types/foraging',
    dropTable: [{ itemHrid: '/items/egg', dropRate: 1, minCount: 1, maxCount: 1 }],
};
const COOK = {
    hrid: '/actions/cooking/donut',
    name: 'Donut',
    type: '/action_types/cooking',
    coinCost: 0,
    inputItems: [],
    outputItems: [{ itemHrid: '/items/donut', count: 1 }],
};

function stats() {
    return document.querySelector('.Header_actionName_abc123').textContent;
}

describe('the running action reads its tea bonuses from its own loadout', () => {
    beforeEach(() => {
        document.body.innerHTML = '<div class="Header_actionName_abc123">Egg</div>';
        actionTimeDisplay.displayElement = null;
        actionTimeDisplay.profitElement = null;
        actionTimeDisplay.runElement = null;
        actionTimeDisplay.actionNameObserver = null;
        actionTimeDisplay.updateActionBarProfit = () => {};
        actionTimeDisplay.updateRunSoFar = () => {};
        game.calls = [];
        game.loadoutAsks = [];
        game.handlers = {};
        game.personal = {};
        game.efficiency = 0;
        game.action = {
            id: 7,
            actionHrid: FORAGE.hrid,
            hasMaxCount: true,
            maxCount: 100,
            currentCount: 0,
            ordinal: 0,
            isDone: false,
            characterLoadoutID: 0,
        };
    });

    test('a gathering tea slotted but not in the loadout context is not counted', () => {
        game.details = FORAGE;
        game.wornDrinks = [{ itemHrid: GATHERING_TEA }];
        game.loadoutDrinks = [];
        actionTimeDisplay.updateDisplay();
        // 3.6s → 1000 actions/hr, one egg each, no tea doubling
        expect(stats()).toContain('1000 actions/hr (1000 items/hr)');
    });

    test('a gathering tea in the loadout context is counted', () => {
        game.details = FORAGE;
        game.wornDrinks = [];
        game.loadoutDrinks = [{ itemHrid: GATHERING_TEA }];
        actionTimeDisplay.updateDisplay();
        expect(stats()).toContain('(2000 items/hr)');
    });

    test('Gourmet comes from the loadout context too', () => {
        document.body.innerHTML = '<div class="Header_actionName_abc123">Donut</div>';
        game.details = COOK;
        game.action.actionHrid = COOK.hrid;
        game.wornDrinks = [{ itemHrid: GOURMET_TEA }];
        game.loadoutDrinks = [];
        actionTimeDisplay.updateDisplay();
        expect(stats()).toContain('(1000 items/hr)');
    });

    test('a Seal of Gourmet adds to the Gourmet tea, as the profit figures count it', () => {
        document.body.innerHTML = '<div class="Header_actionName_abc123">Donut</div>';
        game.details = COOK;
        game.action.actionHrid = COOK.hrid;
        game.loadoutDrinks = [{ itemHrid: GOURMET_TEA }];
        game.personal = { '/buff_types/gourmet': 0.1 };
        actionTimeDisplay.updateDisplay();
        // 1000 crafts/hr x (1 + tea 1 + seal 0.1)
        expect(stats()).toContain('(2100 items/hr)');
    });

    test('a Seal of Gourmet alone still counts', () => {
        document.body.innerHTML = '<div class="Header_actionName_abc123">Donut</div>';
        game.details = COOK;
        game.action.actionHrid = COOK.hrid;
        game.loadoutDrinks = [];
        game.personal = { '/buff_types/gourmet': 0.1 };
        actionTimeDisplay.updateDisplay();
        expect(stats()).toContain('(1100 items/hr)');
    });

    test('speed and efficiency get the same context', () => {
        game.details = FORAGE;
        game.loadoutDrinks = [{ itemHrid: GATHERING_TEA }];
        actionTimeDisplay.updateDisplay();
        expect(game.calls.at(-1)?.drinks).toEqual(game.loadoutDrinks);
    });
    test('the running action asks for the context as the running one: it runs on the gear worn now', () => {
        game.details = FORAGE;
        game.action.characterLoadoutID = 30284;
        actionTimeDisplay.updateDisplay();
        expect(game.loadoutAsks).toContainEqual({ id: 30284, running: true });
    });

    test('items/hr adds up every drop of a zone action, not just the first', () => {
        // Farmland-like: four drops at 0.3, averages 3.5, 3.5, 7.5 and 2 -> 0.3 * 16.5 = 4.95 items per action
        game.details = {
            ...FORAGE,
            dropTable: [
                { itemHrid: '/items/a', dropRate: 0.3, minCount: 1, maxCount: 6 },
                { itemHrid: '/items/b', dropRate: 0.3, minCount: 1, maxCount: 6 },
                { itemHrid: '/items/c', dropRate: 0.3, minCount: 5, maxCount: 10 },
                { itemHrid: '/items/d', dropRate: 0.3, minCount: 1, maxCount: 3 },
            ],
        };
        game.wornDrinks = [];
        game.loadoutDrinks = [];
        actionTimeDisplay.updateDisplay();
        // 3.6s -> 1000 actions/hr
        expect(stats()).toContain('1000 actions/hr (4950 items/hr)');
    });

    test('an alchemy action shows no items/hr, not its action count again', () => {
        game.details = { ...FORAGE, type: '/action_types/alchemy', dropTable: null, outputItems: null };
        game.wornDrinks = [];
        game.loadoutDrinks = [];
        actionTimeDisplay.updateDisplay();
        expect(stats()).toContain('1000 actions/hr');
        expect(stats()).not.toContain('items/hr');
    });

    test('a buff change mid-run repaints the bar (an endless action never changes its header text)', () => {
        game.details = FORAGE;
        game.loadoutDrinks = [];
        actionTimeDisplay.enableBar();
        expect(typeof game.handlers.buffs_updated).toBe('function');
        actionTimeDisplay.updateDisplay();
        expect(stats()).toContain('(1000 items/hr)');

        game.loadoutDrinks = [{ itemHrid: GATHERING_TEA }];
        game.handlers.buffs_updated();
        expect(stats()).toContain('(2000 items/hr)');
        actionTimeDisplay.disableBar();
    });

    test('a drink slot change mid-run repaints the bar, whether or not a buff message follows it', () => {
        game.details = FORAGE;
        game.loadoutDrinks = [{ itemHrid: GATHERING_TEA }];
        actionTimeDisplay.enableBar();
        expect(typeof game.handlers.consumables_updated).toBe('function');
        // The buff message lands first, while the slots still hold the tea: nothing to repaint yet
        game.handlers.buffs_updated();
        expect(stats()).toContain('(2000 items/hr)');

        // The slots message is the one that takes the tea away, and no buff message comes after it
        game.loadoutDrinks = [];
        game.handlers.consumables_updated();
        expect(stats()).toContain('(1000 items/hr)');

        actionTimeDisplay.disableBar();
        expect(game.handlers.consumables_updated).toBeUndefined();
    });

    test('an endless action repaints as it completes (a level gained mid-run raises its efficiency)', () => {
        game.details = FORAGE;
        game.loadoutDrinks = [];
        game.action = { ...game.action, hasMaxCount: false, maxCount: 0 };
        actionTimeDisplay.enableBar();
        expect(typeof game.handlers.action_completed).toBe('function');
        actionTimeDisplay.updateDisplay();
        expect(stats()).toContain('1000 actions/hr (1000 items/hr)');

        // The completion that gained the level: the header text is the same, the efficiency is not
        game.efficiency = 100;
        game.handlers.action_completed();
        expect(stats()).toContain('2000 actions/hr (2000 items/hr)');

        actionTimeDisplay.disableBar();
        expect(game.handlers.action_completed).toBeUndefined();
    });

    test('a counted action and a fight are left to their own repaints on a completion', () => {
        game.details = FORAGE;
        game.loadoutDrinks = [];
        actionTimeDisplay.enableBar();
        actionTimeDisplay.updateDisplay();
        const calls = game.calls.length;

        // Counted: its header changes with the completion, and that mutation repaints it
        game.handlers.action_completed();
        expect(game.calls.length).toBe(calls);

        game.action = { ...game.action, hasMaxCount: false, actionHrid: '/actions/combat/fly' };
        game.handlers.action_completed();
        expect(game.calls.length).toBe(calls);
        actionTimeDisplay.disableBar();
    });
});
