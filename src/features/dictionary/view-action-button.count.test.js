/** @vitest-environment happy-dom */

/**
 * The count View Action fills in, pressed from an item popup over an open action panel. Recipes are the game's:
 * a charm takes the tier below it as an input and again in its upgrade slot.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ settings: {}, inventory: [], currentActions: [], gameData: null }));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key] ?? false,
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getInventory: () => state.inventory,
        getItemDetails: (hrid) => state.gameData.itemDetailMap[hrid] ?? null,
        getActionDetails: (hrid) => state.gameData.actionDetailMap[hrid] ?? null,
        getCurrentActions: () => state.currentActions,
        getMarketListings: () => [],
        getCurrentCharacterId: () => 'c1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/action-context.js', () => {
    const context = () => ({ equipment: new Map(), drinks: [] });
    return { resolveActionContext: context, resolveLoadoutContext: context };
});
vi.mock('../../utils/item-navigation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    navigateToItem: () => true,
}));
vi.mock('../../utils/react-input.js', () => ({ setReactInputValue: vi.fn() }));

const { default: viewActionButton } = await import('./view-action-button.js');
const { setReactInputValue } = await import('../../utils/react-input.js');

const action = (hrid, type, output, outputCount, inputItems, upgradeItemHrid = '') => ({
    hrid,
    name: output.name,
    type: `/action_types/${type}`,
    inputItems,
    upgradeItemHrid,
    outputItems: [{ itemHrid: output.hrid, count: outputCount }],
});

const ITEMS = {
    basic: { hrid: '/items/basic_brewing_charm', name: 'Basic Brewing Charm', isTradable: true },
    advanced: { hrid: '/items/advanced_brewing_charm', name: 'Advanced Brewing Charm', isTradable: true },
    trainee: { hrid: '/items/trainee_brewing_charm', name: 'Trainee Brewing Charm', isTradable: false },
    amber: { hrid: '/items/amber', name: 'Amber', isTradable: true },
    crushed: { hrid: '/items/crushed_amber', name: 'Crushed Amber', isTradable: true },
    coffee: { hrid: '/items/super_defense_coffee', name: 'Super Defense Coffee', isTradable: true },
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    document.body.innerHTML = '';
    state.settings = {};
    state.inventory = [];
    state.currentActions = [];
    const actions = [
        action('/actions/crafting/basic_brewing_charm', 'crafting', ITEMS.basic, 1, [
            { itemHrid: ITEMS.trainee.hrid, count: 1 },
        ]),
        action(
            '/actions/crafting/advanced_brewing_charm',
            'crafting',
            ITEMS.advanced,
            1,
            [{ itemHrid: ITEMS.basic.hrid, count: 8 }],
            ITEMS.basic.hrid
        ),
        action('/actions/crafting/crushed_amber', 'crafting', ITEMS.crushed, 15, [
            { itemHrid: ITEMS.amber.hrid, count: 1 },
        ]),
        action('/actions/brewing/super_defense_coffee', 'brewing', ITEMS.coffee, 1, [
            { itemHrid: ITEMS.crushed.hrid, count: 1 },
        ]),
    ];
    state.gameData = {
        itemDetailMap: Object.fromEntries(Object.values(ITEMS).map((item) => [item.hrid, item])),
        actionDetailMap: Object.fromEntries(actions.map((entry) => [entry.hrid, entry])),
    };
});

afterEach(() => {
    viewActionButton.disable();
    vi.useRealTimers();
});

const bag = (itemHrid, count, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: '/item_locations/inventory',
});

/** Open an action panel at a count, press View Action on one of its items, and read the count filled in */
function pressViewAction(panelTitle, runs, item, slot = '') {
    document.body.innerHTML =
        `<div class="SkillActionDetail_name__a">${panelTitle}</div>${slot}` +
        `<div class="SkillActionDetail_maxActionCountInput__b"><input value="${runs}" /></div>` +
        `<div class="Item_actionMenu__c"><div class="Item_name__d">${item.name}</div></div>`;
    const menu = document.querySelector('.Item_actionMenu__c');
    viewActionButton.injectPopupButton(menu);
    menu.querySelector('.mwi-view-action-popup-button').click();
    vi.advanceTimersByTime(200);
    return setReactInputValue.mock.calls[0]?.[1] ?? null;
}

const slotShowing = (level) =>
    '<div class="SkillActionDetail_upgradeItemSelectorInput__e">' +
    '<svg><use href="/static/media/items_sprite.0a1b2c.svg#basic_brewing_charm"></use></svg>' +
    `<div class="Item_enhancementLevel__f">${level ? `+${level}` : ''}</div></div>`;

describe('the count View Action fills', () => {
    test('a charm needed as an input and in the upgrade slot counts both', () => {
        state.inventory = [bag(ITEMS.basic.hrid, 3)];
        // 2 crafts: 16 as inputs and 2 in the slot, 3 held
        expect(pressViewAction('Advanced Brewing Charm', 2, ITEMS.basic, slotShowing(0))).toBe(15);
    });

    test('an enhanced copy in the slot leaves only the inputs to make', () => {
        state.inventory = [bag(ITEMS.basic.hrid, 3), bag(ITEMS.basic.hrid, 1, 5)];
        expect(pressViewAction('Advanced Brewing Charm', 1, ITEMS.basic, slotShowing(5))).toBe(5);
    });

    test('the queue is left out when Missing Mats is set to ignore it', () => {
        state.inventory = [bag(ITEMS.basic.hrid, 9)];
        state.currentActions = [
            {
                id: 1,
                ordinal: 0,
                actionHrid: '/actions/crafting/advanced_brewing_charm',
                hasMaxCount: true,
                maxCount: 1,
                currentCount: 0,
                isDone: false,
            },
        ];
        expect(pressViewAction('Advanced Brewing Charm', 2, ITEMS.basic, slotShowing(0))).toBe(18);
        vi.clearAllMocks();
        state.settings.actions_missingMaterialsButton_ignoreQueue = true;
        expect(pressViewAction('Advanced Brewing Charm', 2, ITEMS.basic, slotShowing(0))).toBe(9);
    });

    test('a craft that gives several items is filled in crafts, rounded up', () => {
        state.inventory = [bag(ITEMS.crushed.hrid, 10)];
        // 290 crushed gems short, 15 a craft
        expect(pressViewAction('Super Defense Coffee', 300, ITEMS.crushed)).toBe(20);
    });

    test('with nothing short, no count is filled', () => {
        state.inventory = [bag(ITEMS.crushed.hrid, 300)];
        expect(pressViewAction('Super Defense Coffee', 300, ITEMS.crushed)).toBeNull();
    });
});
