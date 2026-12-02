/** @vitest-environment happy-dom */

/**
 * Market Refined Version Toggle: the counterpart mapping, when the button shows, what it says,
 * and which navigation call a press makes. The navigation itself is the game's and is not run.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(() => true),
    canOpen: vi.fn(() => true),
    settingOn: true,
    itemDetailMap: {
        '/items/sword': { name: 'Sword', equipmentDetail: {} },
        '/items/sword_refined': { name: 'Refined Sword', equipmentDetail: {} },
        '/items/cheese': { name: 'Cheese' },
        '/items/lonely_helm': { name: 'Lonely Helm', equipmentDetail: {} },
        '/items/fake_refined': { name: 'Fake Refined', equipmentDetail: {} },
    },
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => mocks.settingOn } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ itemDetailMap: mocks.itemDetailMap }) },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: mocks.navigate,
    canOpenInMarketplace: mocks.canOpen,
}));

const { default: toggle, counterpartOf, readNavRow, REFINED_TOGGLE_ID } = await import('./refined-version-toggle.js');

/**
 * Draw an order-book page.
 * @param {string} spriteId - Item icon sprite id
 * @param {{level?: number, allLevels?: boolean}} [options] - A "+N" badge; the all-levels view's nav row
 */
function drawPage(spriteId, { level = 0, allLevels = false } = {}) {
    const badge = level > 0 ? `<div class="Item_enhancementLevel__z">+${level}</div>` : '';
    const levelsButton = allLevels ? '' : '<button id="native-levels">View All Enhancement Levels</button>';
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketplacePanel__a">
            <div class="MarketplacePanel_currentItem__c">
                <svg><use href="/static/media/items_sprite.svg#${spriteId}"></use></svg>${badge}
            </div>
            <div class="MarketplacePanel_marketNavButtonContainer__d">
                <button id="native-back">View All Items</button>
                ${levelsButton}
                <button id="native-refresh">Refresh</button>
            </div>
        </div>
    `;
}

const button = () => document.getElementById(REFINED_TOGGLE_ID);

beforeEach(() => {
    mocks.navigate.mockClear();
    mocks.canOpen.mockReturnValue(true);
    mocks.settingOn = true;
});

afterEach(() => {
    toggle.cleanup();
    document.body.innerHTML = '';
});

describe('counterpartOf', () => {
    test('a regular item pairs with its _refined hrid', () => {
        expect(counterpartOf('/items/sword', mocks.itemDetailMap)).toEqual({
            hrid: '/items/sword_refined',
            toRefined: true,
        });
    });

    test('a refined item pairs with the hrid without the suffix', () => {
        expect(counterpartOf('/items/sword_refined', mocks.itemDetailMap)).toEqual({
            hrid: '/items/sword',
            toRefined: false,
        });
    });

    test('no counterpart: none exists, or it is not equipment', () => {
        expect(counterpartOf('/items/lonely_helm', mocks.itemDetailMap)).toBeNull();
        expect(counterpartOf('/items/cheese', mocks.itemDetailMap)).toBeNull();
        // Only the refined half exists
        expect(counterpartOf('/items/fake_refined', mocks.itemDetailMap)).toBeNull();
        expect(counterpartOf(null, mocks.itemDetailMap)).toBeNull();
    });
});

describe('readNavRow', () => {
    test('finds Refresh by position on both views, whatever its label says', () => {
        drawPage('sword');
        document.getElementById('native-refresh').textContent = '刷新';
        let row = readNavRow(document.querySelector('[class*="marketNavButtonContainer"]'));
        expect(row.refresh.id).toBe('native-refresh');
        expect(row.singleLevel).toBe(true);

        drawPage('sword', { allLevels: true });
        document.getElementById('native-refresh').textContent = '刷新';
        row = readNavRow(document.querySelector('[class*="marketNavButtonContainer"]'));
        expect(row.refresh.id).toBe('native-refresh');
        expect(row.singleLevel).toBe(false);
    });

    test("a Chinese row with another script's badge keeps the level and the button", () => {
        drawPage('sword_refined', { level: 15 });
        const row = document.querySelector('[class*="marketNavButtonContainer"]');
        document.getElementById('native-refresh').textContent = '刷新';
        row.insertAdjacentHTML('beforeend', '<div class="other-script-badge"><button>☆</button></div>');
        const read = readNavRow(row);
        expect(read.refresh.id).toBe('native-refresh');
        expect(read.singleLevel).toBe(true);

        drawPage('sword_refined', { allLevels: true });
        const allRow = document.querySelector('[class*="marketNavButtonContainer"]');
        document.getElementById('native-refresh').textContent = '刷新';
        allRow.insertAdjacentHTML('beforeend', '<div class="other-script-badge"><button>☆</button></div>');
        expect(readNavRow(allRow)?.refresh.id).toBe('native-refresh');
    });
});

describe("another script's badge in the nav row", () => {
    /**
     * The row as the game draws it on live (no star button of its own), with another script's badge
     * after Refresh holding buttons of its own, as one does when it has something to offer.
     * @param {{allLevels?: boolean}} [options] - The all-levels view's row
     */
    function drawLiveRow({ allLevels = false } = {}) {
        drawPage('sword_refined', { allLevels });
        const badge = document.createElement('div');
        badge.className = 'other-script-badge';
        badge.innerHTML = '<span>Flip +12%</span><button>Buy at 61.5M</button><button>☆</button>';
        document.querySelector('[class*="marketNavButtonContainer"]').appendChild(badge);
        return badge;
    }

    test("readNavRow finds the game's Refresh, never a badge button, on both views", () => {
        drawLiveRow();
        let row = readNavRow(document.querySelector('[class*="marketNavButtonContainer"]'));
        expect(row.refresh.id).toBe('native-refresh');
        expect(row.singleLevel).toBe(true);

        drawLiveRow({ allLevels: true });
        row = readNavRow(document.querySelector('[class*="marketNavButtonContainer"]'));
        expect(row.refresh.id).toBe('native-refresh');
        expect(row.singleLevel).toBe(false);
    });

    test('the toggle sits in the row before Refresh and survives the badge redrawing', () => {
        const badge = drawLiveRow({ allLevels: true });
        toggle.initialize();
        expect(button().parentElement.className).toContain('marketNavButtonContainer');
        expect(button().nextElementSibling.id).toBe('native-refresh');

        badge.innerHTML = '<span>No flip</span><button>☆</button>';
        expect(button()).not.toBeNull();
    });
});

describe('the toggle button', () => {
    test('regular to refined: offered before Refresh, labelled with where it goes', () => {
        drawPage('sword');
        toggle.initialize();
        expect(button().textContent).toBe('⇄ Refined');
        expect(button().nextElementSibling.id).toBe('native-refresh');
    });

    test('refined to regular', () => {
        drawPage('sword_refined');
        toggle.initialize();
        expect(button().textContent).toBe('⇄ Regular');
    });

    test('hidden when the item has no counterpart', () => {
        drawPage('lonely_helm');
        toggle.initialize();
        expect(button()).toBeNull();
        drawPage('cheese');
        toggle._update();
        expect(button()).toBeNull();
    });

    test('hidden when the counterpart cannot be opened in the marketplace', () => {
        mocks.canOpen.mockReturnValue(false);
        drawPage('sword');
        toggle.initialize();
        expect(button()).toBeNull();
    });

    test('not started with the setting off', () => {
        mocks.settingOn = false;
        drawPage('sword');
        toggle.initialize();
        expect(button()).toBeNull();
    });

    test('single-level view: opens the other item at the same enhancement level', () => {
        drawPage('sword', { level: 7 });
        toggle.initialize();
        button().click();
        expect(mocks.navigate).toHaveBeenCalledTimes(1);
        expect(mocks.navigate).toHaveBeenCalledWith('/items/sword_refined', 7);
    });

    test('single-level view at +0 (no badge) opens +0', () => {
        drawPage('sword_refined');
        toggle.initialize();
        button().click();
        expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 0);
    });

    test('all-levels view: opens the other item at +0 (the handler has no all-levels argument)', () => {
        drawPage('sword', { allLevels: true });
        toggle.initialize();
        expect(button().title).toContain('+0');
        button().click();
        expect(mocks.navigate).toHaveBeenCalledWith('/items/sword_refined', 0);
    });

    test('a refused navigation does nothing further', () => {
        mocks.navigate.mockReturnValueOnce(false);
        drawPage('sword');
        toggle.initialize();
        expect(() => button().click()).not.toThrow();
        expect(mocks.navigate).toHaveBeenCalledTimes(1);
    });

    test('follows the open item and the level badge across redraws, one button at a time', () => {
        drawPage('sword', { level: 3 });
        toggle.initialize();
        drawPage('sword_refined', { level: 5 });
        toggle._update();
        expect(document.querySelectorAll(`#${REFINED_TOGGLE_ID}`)).toHaveLength(1);
        expect(button().textContent).toBe('⇄ Regular');
        button().click();
        expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 5);
    });

    test('cleanup takes the button out', () => {
        drawPage('sword');
        toggle.initialize();
        toggle.cleanup();
        expect(button()).toBeNull();
    });
});
