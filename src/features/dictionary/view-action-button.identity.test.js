/** @vitest-environment happy-dom */

/**
 * The Item Dictionary's View Action button works out which item and which action it is looking at.
 * The game translates every name it draws, so the English-name lookup misses on a non-English
 * client; the item popup's icon sprite and the action modal's component props do not change with
 * the language. These tests drive the two entry points that used to read names only.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const lookups = vi.hoisted(() => ({
    itemsByName: {},
    itemsByIcon: {},
    actionsByName: {},
    fiberAction: null,
    materialCalls: [],
}));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToEnhanceItem: () => false,
    navigateToItem: vi.fn(),
    findActionForItem: vi.fn(() => null),
}));
vi.mock('../../utils/react-input.js', () => ({ setReactInputValue: vi.fn() }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => false } }));
vi.mock('../../core/data-manager.js', () => ({ default: { getActionDetails: () => null } }));
vi.mock('../../utils/material-calculator.js', () => ({
    mergeMaterialsByItem: (materials) => materials,
    calculateMaterialRequirements: (actionHrid, numActions) => {
        lookups.materialCalls.push({ actionHrid, numActions });
        return [{ itemHrid: '/items/milk', missing: 3 }];
    },
}));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getItemHridFromName: (name) => lookups.itemsByName[name] ?? null,
    getActionHridFromName: (name) => (name === 'Cheese' ? '/actions/cheesesmithing/cheese' : null),
    getActionHridFromFiber: () => lookups.fiberAction,
    getItemHridFromIconHref: (href) => (href ? (lookups.itemsByIcon[href] ?? null) : null),
    getIconHref: (el) => el.querySelector('svg use')?.getAttribute('href') ?? null,
}));

const { default: viewActionButton } = await import('./view-action-button.js');
const { findActionForItem } = await import('../../utils/item-navigation.js');

const MILK_ICON = '/static/media/items_sprite.0a1b2c.svg#milk';

beforeEach(() => {
    document.body.innerHTML = '';
    lookups.itemsByName = {};
    lookups.itemsByIcon = {};
    lookups.fiberAction = null;
    lookups.materialCalls = [];
    vi.clearAllMocks();
});

describe('the item popup', () => {
    /** An item action menu as the game draws it: the item's icon, then its (translated) name */
    const popup = (name, icon) => {
        const menu = document.createElement('div');
        menu.className = 'Item_actionMenu__x';
        menu.innerHTML =
            (icon ? `<svg><use href="${icon}"></use></svg>` : '') + `<div class="Item_name__y">${name}</div>`;
        document.body.appendChild(menu);
        return menu;
    };

    test('a translated item name is resolved by its icon', () => {
        lookups.itemsByIcon = { [MILK_ICON]: '/items/milk' };

        viewActionButton.injectPopupButton(popup('牛奶', MILK_ICON));

        expect(findActionForItem).toHaveBeenCalledWith('/items/milk');
    });

    test('View Action that opens nothing leaves the count box on screen alone', async () => {
        vi.useFakeTimers();
        try {
            const { navigateToItem } = await import('../../utils/item-navigation.js');
            const { setReactInputValue } = await import('../../utils/react-input.js');
            lookups.itemsByName = { Milk: '/items/milk' };
            findActionForItem.mockReturnValueOnce({ actionHrid: '/actions/milking/cow', type: 'gathering' });
            navigateToItem.mockReturnValue(false);
            // The action panel the popup was opened from, asking for 5 cheese
            document.body.innerHTML =
                '<div class="SkillActionDetail_name__z">Cheese</div>' +
                '<div class="maxActionCountInput"><input value="5" /></div>';

            const menu = popup('Milk', null);
            viewActionButton.injectPopupButton(menu);
            menu.querySelector('.mwi-view-action-popup-button').click();
            vi.advanceTimersByTime(2000);

            expect(setReactInputValue).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    test('an icon-less English popup still resolves by its name', () => {
        lookups.itemsByName = { Milk: '/items/milk' };

        viewActionButton.injectPopupButton(popup('Milk', null));

        expect(findActionForItem).toHaveBeenCalledWith('/items/milk');
    });

    test('a translated popup with no icon cannot be resolved', () => {
        viewActionButton.injectPopupButton(popup('牛奶', null));

        expect(findActionForItem).not.toHaveBeenCalled();
    });
});

describe('the action modal behind the missing count', () => {
    const modal = (title) => {
        const nameEl = document.createElement('div');
        nameEl.className = 'SkillActionDetail_name__x';
        nameEl.textContent = title;
        const count = document.createElement('div');
        count.className = 'maxActionCountInput__y';
        count.innerHTML = '<input value="10" />';
        document.body.append(nameEl, count);
    };

    test('a translated modal title is resolved by the modal props', () => {
        lookups.fiberAction = '/actions/cheesesmithing/cheese';
        modal('奶酪');

        expect(viewActionButton._calcMissingFromGameData('/items/milk')).toBe(3);
        expect(lookups.materialCalls).toEqual([{ actionHrid: '/actions/cheesesmithing/cheese', numActions: 10 }]);
    });

    test('an English title still resolves when the props name nothing', () => {
        modal('Cheese');

        expect(viewActionButton._calcMissingFromGameData('/items/milk')).toBe(3);
    });

    test('a translated title the props cannot name resolves to nothing', () => {
        modal('奶酪');

        expect(viewActionButton._calcMissingFromGameData('/items/milk')).toBeNull();
        expect(lookups.materialCalls).toEqual([]);
    });
});

describe('the item dictionary', () => {
    test('a translated dictionary title is resolved by the item icon under it', () => {
        lookups.itemsByIcon = { [MILK_ICON]: '/items/milk' };
        findActionForItem.mockReturnValueOnce({ actionHrid: '/actions/milking/cow', type: 'gathering' });
        document.body.innerHTML =
            '<div class="ItemDictionary_modalContent__a"><h1 class="ItemDictionary_title__b">牛奶</h1>' +
            `<div class="ItemDictionary_itemAndDescription__c"><svg><use href="${MILK_ICON}"></use></svg></div></div>`;

        viewActionButton.injectButton(document.querySelector('[class*="ItemDictionary_title"]'));
        const button = document.querySelector('.mwi-view-action-button');
        viewActionButton.disable();

        expect(findActionForItem).toHaveBeenCalledWith('/items/milk');
        expect(button).not.toBeNull();
    });
});
