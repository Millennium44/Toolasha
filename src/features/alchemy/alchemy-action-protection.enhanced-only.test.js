/**
 * @vitest-environment happy-dom
 *
 * "Only enhanced copies" leaves +0 unguarded. Anything short of a positive +0 stays guarded: a readable level,
 * a readable record and a +0 copy in the bag are all needed before a press goes through.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    disk: new Map(),
    unreadable: new Set(),
    held: new Map(),
    inventory: [],
    character: '1',
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: () => 0 } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            // A read the test holds back until it says so
            if (world.held.has(key)) await world.held.get(key);
            if (world.unreadable.has(key)) return null;
            return world.disk.has(key)
                ? { found: true, value: structuredClone(world.disk.get(key)) }
                : { found: false, value: null };
        },
        parseJSON: (raw) => raw,
        setJSON: async (key, value, _store, _immediate, options = {}) => {
            const next = options.fold ? options.fold(structuredClone(world.disk.get(key)), value) : value;
            world.disk.set(key, structuredClone(next));
            options.onLanded?.();
            return true;
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.character,
        getItemDetails: () => ({ categoryHrid: '/item_categories/equipment' }),
        getInventory: () => world.inventory,
        getCurrentActions: () => [],
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cheese_sword': {
                    categoryHrid: '/item_categories/equipment',
                    enhancementCosts: [{}],
                    alchemyDetail: { decomposeItems: [{}] },
                },
                '/items/milk': { categoryHrid: '/item_categories/resource', alchemyDetail: { decomposeItems: [{}] } },
            },
        }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../actions/action-panel-sort.js', () => ({
    default: { isPinned: () => false, togglePin: async () => {} },
}));

const { alchemyActionProtection: protection } = await import('./alchemy-action-protection.js');

const EQUIPMENT = '/item_categories/equipment';
const CATEGORIES = 'alchemyProtectedCategories_1';
const ENHANCED = 'alchemyEnhancedOnlyProtection_1';

const stack = (enhancementLevel) => ({
    itemHrid: '/items/cheese_sword',
    itemLocationHrid: '/item_locations/inventory',
    enhancementLevel,
    count: 1,
});

/** The alchemy panel set to a sword; `badge` is the tile's level markup */
function renderPanel(badge = '') {
    document.body.innerHTML = `
        <div class="AlchemyPanel_tabsComponentContainer__x"><div role="tab" aria-selected="true">Decompose</div></div>
        <div class="SkillActionDetail_alchemyComponent__x">
            <div class="SkillActionDetail_itemRequirements__x">
                <div class="Item_itemContainer__x"><svg><use href="/sprite.svg#cheese_sword"></use></svg>${badge}</div>
            </div>
            <div class="SkillActionDetail_buttonsContainer__x"><button>Start</button></div>
        </div>`;
    return document.querySelector('[class*="buttonsContainer"] button');
}

const level = (text) => `<div class="Item_enhancementLevel__x">${text}</div>`;
const guarded = (badge) => protection.protectedCategoryFor(renderPanel(badge)) !== null;
const box = () => document.querySelector(`input[data-category-hrid="${EQUIPMENT}"]`);
const sub = () => document.querySelector(`input[data-enhanced-only="decompose|${EQUIPMENT}"]`);
const tick = async (input, checked) => {
    input.checked = checked;
    input.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('switched off while its list is still being read', () => {
    test('nothing is registered on the page, also when it is switched back on meanwhile', async () => {
        world.disk = new Map([[CATEGORIES, { decompose: [EQUIPMENT] }]]);
        world.character = '1';
        let release;
        world.held = new Map([[CATEGORIES, new Promise((resolve) => (release = resolve))]]);
        const added = vi.spyOn(document, 'addEventListener');
        const visibility = () => added.mock.calls.filter(([type]) => type === 'visibilitychange').length;

        const first = protection.initialize();
        protection.disable();
        const second = protection.initialize();
        release();
        await Promise.all([first, second]);
        expect(visibility()).toBe(1);

        protection.disable();
        const third = protection.initialize();
        protection.disable();
        await third;
        expect(visibility()).toBe(1);
        added.mockRestore();
        world.held = new Map();
    });
});

describe('alchemy protection for enhanced copies only', () => {
    beforeEach(() => {
        world.disk = new Map([[CATEGORIES, { decompose: [EQUIPMENT] }]]);
        world.unreadable = new Set();
        world.held = new Map();
        world.inventory = [stack(0), stack(5)];
        world.character = '1';
    });

    afterEach(() => {
        protection.disable();
        document.body.innerHTML = '';
    });

    test('is off by default: +0 is guarded and nothing is written', async () => {
        await protection.initialize();
        expect(guarded()).toBe(true);
        expect(world.disk.has(ENHANCED)).toBe(false);
    });

    test('lets a +0 copy through and keeps +5 guarded', async () => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        await protection.initialize();
        expect(guarded()).toBe(false);
        expect(guarded(level('+0'))).toBe(false);
        expect(guarded(level('+5'))).toBe(true);
        expect(guarded(level('+10'))).toBe(true);
    });

    test('guards when the level cannot be read', async () => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        await protection.initialize();
        expect(guarded(level('?'))).toBe(true);
        // A renamed badge class still shows its figure
        expect(guarded('<div class="Item_level__x">+5</div>')).toBe(true);
        // No +0 copy held, so a tile without a badge cannot be one
        world.inventory = [stack(5)];
        expect(guarded()).toBe(true);
        world.inventory = null;
        expect(guarded()).toBe(true);
    });

    test('guards every level when the choices cannot be read, or are another character’s', async () => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        world.unreadable.add(ENHANCED);
        await protection.initialize();
        expect(guarded()).toBe(true);

        protection.disable();
        world.unreadable.clear();
        world.character = '2';
        world.disk.set('alchemyProtectedCategories_2', { decompose: [EQUIPMENT] });
        await protection.initialize();
        expect(guarded()).toBe(true);
    });

    test('a box per enhanceable category saves the choice, and unticking the category forgets it', async () => {
        await protection.initialize();
        await protection.openConfigPopup();
        expect(sub().checked).toBe(false);
        expect(document.querySelectorAll('input[data-enhanced-only]')).toHaveLength(1);

        await tick(sub(), true);
        expect(world.disk.get(ENHANCED)).toEqual({ decompose: [EQUIPMENT] });
        expect(world.disk.get(CATEGORIES)).toEqual({ decompose: [EQUIPMENT] });
        expect(guarded()).toBe(false);

        // Rendering the panel replaced the page, popup and all
        await protection.openConfigPopup();
        expect(sub().checked).toBe(true);
        await tick(box(), false);
        expect(sub().disabled).toBe(true);
        await tick(box(), true);
        expect(sub().checked).toBe(false);
        expect(world.disk.get(ENHANCED)).toEqual({ decompose: [] });
        expect(guarded()).toBe(true);
    });

    test('a category tick clears a choice it could not read', async () => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        world.unreadable.add(ENHANCED);
        await protection.initialize();
        await protection.openConfigPopup();
        await tick(box(), false);
        await tick(box(), true);
        expect(world.disk.get(ENHANCED).decompose).toEqual([]);
    });

    test('a choice another tab saved since this one loaded does not survive an untick and re-tick here', async () => {
        await protection.initialize();
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        await protection.openConfigPopup();
        await tick(box(), false);
        await tick(box(), true);
        expect(world.disk.get(ENHANCED).decompose).toEqual([]);
    });

    test('a real press on Start is held at +5 and goes through at +0', async () => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        await protection.initialize();
        const press = (badge) =>
            !renderPanel(badge).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(press(level('+5'))).toBe(true);
        expect(press('')).toBe(false);
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    test.each([
        ['the tab is shown again', () => document.dispatchEvent(new Event('visibilitychange'))],
        ['the window is focused', () => window.dispatchEvent(new Event('focus'))],
    ])('a choice turned off in another tab is dropped when %s', async (_name, comeBack) => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        await protection.initialize();
        expect(guarded()).toBe(false);

        world.disk.set(ENHANCED, { decompose: [] });
        comeBack();
        await settle();

        expect(guarded()).toBe(true);
    });

    test('every level is guarded while the choices are read again, and after a failed read', async () => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        await protection.initialize();
        world.unreadable.add(ENHANCED);

        document.dispatchEvent(new Event('visibilitychange'));
        expect(guarded()).toBe(true);
        await settle();

        expect(guarded()).toBe(true);
    });

    test('a popup opened before the choices are read is ticked once they are', async () => {
        world.disk.set(ENHANCED, { decompose: [EQUIPMENT] });
        let release;
        world.held.set(ENHANCED, new Promise((resolve) => (release = resolve)));
        const started = protection.initialize();
        await settle();
        await protection.openConfigPopup();
        expect(sub().checked).toBe(false);

        release();
        await started;

        expect(sub().checked).toBe(true);
    });
});
