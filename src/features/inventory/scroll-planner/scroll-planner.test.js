/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const ITEM_DETAIL_MAP = {
    '/items/seal_of_damage': {
        hrid: '/items/seal_of_damage',
        name: 'Scroll Of Damage',
        categoryHrid: '/item_categories/scroll',
        isOpenable: true,
        sortIndex: 1,
    },
    '/items/seal_of_gathering': {
        hrid: '/items/seal_of_gathering',
        name: 'Scroll Of Gathering',
        categoryHrid: '/item_categories/scroll',
        isOpenable: true,
        sortIndex: 2,
    },
    '/items/seal_of_wisdom': {
        hrid: '/items/seal_of_wisdom',
        name: 'Scroll Of Wisdom',
        categoryHrid: '/item_categories/scroll',
        isOpenable: true,
        sortIndex: 3,
    },
    '/items/cheese': { hrid: '/items/cheese', name: 'Cheese', categoryHrid: '/item_categories/food', sortIndex: 9 },
};

const mocks = vi.hoisted(() => ({
    settings: { scrollPlanner: true },
    onClass: vi.fn(),
    unregister: vi.fn(),
    listeners: {},
    store: new Map(),
    writes: [],
    characterId: 'char-1',
    characterItems: [],
    saveGate: null,
    clientData: null,
    characterData: null,
}));

vi.mock('../../../core/config.js', () => ({ default: { getSetting: (key) => mocks.settings[key] } }));
vi.mock('../../../core/dom-observer.js', () => ({ default: { onClass: mocks.onClass } }));
vi.mock('../../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, _store, fallback) => (mocks.store.has(key) ? mocks.store.get(key) : fallback)),
        // As the real getJSON: a stored string is parsed as JSON, and one that is not JSON gives the fallback
        getJSON: vi.fn(async (key, _store, fallback) => {
            if (!mocks.store.has(key)) return fallback;
            const raw = mocks.store.get(key);
            if (typeof raw !== 'string') return raw;
            try {
                return JSON.parse(raw);
            } catch {
                return fallback;
            }
        }),
        setJSON: vi.fn(async (key, value) => {
            if (mocks.saveGate) await mocks.saveGate;
            mocks.writes.push(['set', key, mocks.characterId]);
            mocks.store.set(key, JSON.parse(JSON.stringify(value)));
            return true;
        }),
        delete: vi.fn(async (key) => {
            mocks.writes.push(['delete', key, mocks.characterId]);
            mocks.store.delete(key);
            return true;
        }),
    },
}));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        on: (event, fn) => {
            mocks.listeners[event] = fn;
        },
        off: (event, fn) => {
            if (mocks.listeners[event] === fn) delete mocks.listeners[event];
        },
        get characterItems() {
            return mocks.characterItems;
        },
        get characterData() {
            return mocks.characterData;
        },
        getCurrentCharacterId: () => mocks.characterId,
        getInitClientData: () => mocks.clientData || { itemDetailMap: ITEM_DETAIL_MAP },
        getItemDetails: (hrid) => (mocks.clientData?.itemDetailMap || ITEM_DETAIL_MAP)[hrid] || null,
    },
}));

import { ScrollPlanner } from './scroll-planner.js';
import { resetSpriteSheetCache } from '../../../utils/overlay-format.js';
import { isScrollRunActive } from './scroll-planner-state.js';

const SPRITE = '/static/media/items_sprite.6d12eb9d.svg';
const DAMAGE = '/items/seal_of_damage';
const GATHERING = '/items/seal_of_gathering';
const WISDOM = '/items/seal_of_wisdom';

const inv = (itemHrid, count, extra = {}) => ({
    itemHrid,
    count,
    itemLocationHrid: '/item_locations/inventory',
    enhancementLevel: 0,
    ...extra,
});

/** An item action menu as the game draws it: icon, translated name, quantity field, buttons */
function buildMenu(name, itemHrid) {
    const menu = document.createElement('div');
    menu.className = 'Item_actionMenu__x';
    const icon = itemHrid ? `<svg><use href="${SPRITE}#${itemHrid.split('/').pop()}"></use></svg>` : '';
    menu.innerHTML = `
        <div>${icon}<span class="Item_name__x">${name}</span></div>
        <div class="Item_amountInputContainer__x"><div><input type="number" value="1"></div></div>
        <button class="Button_button__x">Open 1</button>
        <button class="Button_button__x">View Marketplace</button>
    `;
    document.body.appendChild(menu);
    // Mimic the game's label following the quantity field
    const input = menu.querySelector('input');
    input.addEventListener('input', () => {
        menu.querySelector('button').textContent = `Open ${input.value}`;
    });
    return menu;
}

/**
 * Inventory tiles whose click opens that item's menu, as the game does. `ignoredClicks` clicks
 * are swallowed first, like a click landing while an old menu closes or a dialog covers the tile.
 */
function buildInventory(itemHrids, { ignoredClicks = 0 } = {}) {
    const inventory = document.createElement('div');
    inventory.className = 'Inventory_items__x';
    const clicks = [];
    for (const hrid of itemHrids) {
        const tile = document.createElement('div');
        tile.className = 'Item_itemContainer__x';
        tile.innerHTML = `<div class="Item_item__x Item_clickable__x"><svg aria-label="?"><use xlink:href="${SPRITE}#${hrid.split('/').pop()}"></use></svg></div>`;
        tile.getClientRects = () => [{}];
        tile.querySelector('[class*="Item_item"]').addEventListener('click', () => {
            clicks.push(hrid);
            if (clicks.length <= ignoredClicks) return;
            document.querySelectorAll('[class*="Item_actionMenu"]').forEach((menu) => menu.remove());
            buildMenu(ITEM_DETAIL_MAP[hrid].name, hrid);
        });
        inventory.appendChild(tile);
    }
    document.body.appendChild(inventory);
    return clicks;
}

const bar = () => document.querySelector('.toolasha-scroll-planner-bar');

describe('ScrollPlanner', () => {
    let planner;

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = '';
        mocks.settings.scrollPlanner = true;
        mocks.onClass.mockReset();
        mocks.onClass.mockReturnValue(mocks.unregister);
        mocks.unregister.mockReset();
        mocks.listeners = {};
        mocks.store = new Map();
        mocks.writes = [];
        mocks.saveGate = null;
        mocks.clientData = null;
        mocks.characterData = null;
        mocks.characterId = 'char-1';
        mocks.characterItems = [inv(DAMAGE, 5), inv(GATHERING, 8)];
        planner = new ScrollPlanner();
    });

    afterEach(() => {
        planner.cleanup();
        vi.useRealTimers();
    });

    test('does nothing when the setting is off', async () => {
        mocks.settings.scrollPlanner = false;
        await planner.initialize();
        expect(mocks.onClass).not.toHaveBeenCalled();
        expect(mocks.listeners.items_updated).toBeUndefined();
    });

    test('adds a Plan scrolls button to a scroll menu only, once', async () => {
        await planner.initialize();
        const scrollMenu = buildMenu('Scroll Of Damage', DAMAGE);
        const otherMenu = buildMenu('Cheese', '/items/cheese');
        planner.handleActionMenu(scrollMenu);
        planner.handleActionMenu(otherMenu);
        expect(scrollMenu.querySelector('.toolasha-scroll-planner-btn')).not.toBeNull();
        expect(otherMenu.querySelector('.toolasha-scroll-planner-btn')).toBeNull();

        planner.handleActionMenu(scrollMenu);
        expect(scrollMenu.querySelectorAll('.toolasha-scroll-planner-btn')).toHaveLength(1);
    });

    test('a translated menu is resolved by its icon sprite', async () => {
        await planner.initialize();
        const menu = buildMenu('伤害卷轴', DAMAGE);
        planner.handleActionMenu(menu);
        expect(menu.querySelector('.toolasha-scroll-planner-btn')).not.toBeNull();
    });

    test('an icon-less English menu still resolves by its name', async () => {
        await planner.initialize();
        const menu = buildMenu('Scroll Of Damage', null);
        planner.handleActionMenu(menu);
        expect(menu.querySelector('.toolasha-scroll-planner-btn')).not.toBeNull();
    });

    test('rejects an empty plan', async () => {
        await planner.initialize();
        const result = await planner.startRun({});
        expect(result.error).toMatch(/at least one scroll/);
        expect(isScrollRunActive()).toBe(false);
    });

    test('refuses to start while the inventory is not loaded, rather than reading it as none owned', async () => {
        await planner.initialize();
        mocks.characterItems = null;
        const result = await planner.startRun({ [DAMAGE]: 3 });
        expect(result.error).toMatch(/not loaded/);
        expect(isScrollRunActive()).toBe(false);
    });

    test('refuses a plan of scrolls the character does not own', async () => {
        await planner.initialize();
        const result = await planner.startRun({ [WISDOM]: 3 });
        expect(result.error).toMatch(/do not own/);
        expect(isScrollRunActive()).toBe(false);
        // The plan is still remembered, so it can be loaded on a character that has them
        expect(mocks.store.get('scrollPlanner_lastPlan')).toEqual({ [WISDOM]: 3 });
    });

    test('starts a run, saves the plan and the run, fills the quantity and highlights Open without pressing it', async () => {
        await planner.initialize();
        const result = await planner.startRun({ [DAMAGE]: 3, [GATHERING]: 2 });
        expect(result.error).toBeNull();
        expect(isScrollRunActive()).toBe(true);
        expect(mocks.store.get('scrollPlanner_lastPlan')).toEqual({ [DAMAGE]: 3, [GATHERING]: 2 });
        expect(mocks.store.get('scrollPlanner_run_char-1').steps).toHaveLength(2);

        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        const open = menu.querySelector('button');
        const pressed = vi.fn();
        open.addEventListener('click', pressed);
        planner.handleActionMenu(menu);
        expect(menu.querySelector('input').value).toBe('3');
        expect(open.style.outline).toContain('solid');
        vi.advanceTimersByTime(300);
        expect(bar().textContent).toContain('Quantity is filled in');
        expect(bar().textContent).not.toContain('Could not fill');
        expect(pressed).not.toHaveBeenCalled();
    });

    test('says so when the quantity did not take', async () => {
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });
        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        // A game build whose label does not follow the field
        const input = menu.querySelector('input');
        const clone = input.cloneNode();
        input.replaceWith(clone);
        planner.handleActionMenu(menu);
        vi.advanceTimersByTime(300);
        expect(bar().textContent).toContain('Could not fill in the quantity. Set it to 3');
    });

    test('does not touch a menu that is not the current step', async () => {
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });
        const menu = buildMenu('Scroll Of Gathering', GATHERING);
        planner.handleActionMenu(menu);
        expect(menu.querySelector('input').value).toBe('1');
        expect(menu.querySelector('button').style.outline).toBe('');
    });

    test('opens the current scroll menu by its icon, once per step', async () => {
        const clicks = buildInventory([GATHERING, DAMAGE]);
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3, [GATHERING]: 2 });
        await vi.advanceTimersByTimeAsync(300);
        expect(clicks).toEqual([DAMAGE]);

        // A partial open stays on the same step and does not reopen the menu
        mocks.characterItems = [inv(DAMAGE, 4), inv(GATHERING, 8)];
        mocks.listeners.items_updated();
        await vi.advanceTimersByTimeAsync(300);
        expect(clicks).toEqual([DAMAGE]);
        expect(bar().textContent).toContain('Scroll 1 of 2: Scroll Of Damage ×2');

        mocks.characterItems = [inv(DAMAGE, 2), inv(GATHERING, 8)];
        mocks.listeners.items_updated();
        await vi.advanceTimersByTimeAsync(1500);
        expect(clicks).toEqual([DAMAGE, GATHERING]);
    });

    test('a first attempt that opens nothing is retried, and retries stop once the menu is open', async () => {
        const clicks = buildInventory([DAMAGE], { ignoredClicks: 1 });
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });

        await vi.advanceTimersByTimeAsync(200);
        expect(clicks).toEqual([DAMAGE]);
        expect(document.querySelector('[class*="Item_actionMenu"]')).toBeNull();

        await vi.advanceTimersByTimeAsync(400);
        expect(clicks).toEqual([DAMAGE, DAMAGE]);
        expect(document.querySelector('[class*="Item_actionMenu"]')).not.toBeNull();

        // The third attempt finds the menu open and does not click (which could close it again)
        await vi.advanceTimersByTimeAsync(2000);
        expect(clicks).toEqual([DAMAGE, DAMAGE]);
    });

    test('a menu already open for the scroll that stays open is filled in, not clicked', async () => {
        const clicks = buildInventory([DAMAGE]);
        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });
        await vi.advanceTimersByTimeAsync(2000);
        expect(clicks).toEqual([]);
        expect(menu.querySelector('input').value).toBe('3');
        expect(menu.querySelector('button').style.outline).toContain('solid');
    });

    test('the menu Start was pressed from closing after the first look is reopened', async () => {
        const clicks = buildInventory([DAMAGE]);
        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });
        await vi.advanceTimersByTimeAsync(200);
        expect(clicks).toEqual([]);

        menu.remove();
        await vi.advanceTimersByTimeAsync(400);
        expect(clicks).toEqual([DAMAGE]);
        await vi.advanceTimersByTimeAsync(2000);
        expect(clicks).toEqual([DAMAGE]);
    });

    test('counts every stack of a scroll, and advances to the end of the run', async () => {
        // Three stacks of one scroll (two in inventory, one elsewhere) and an over-planned step
        mocks.characterItems = [
            inv(DAMAGE, 2),
            inv(DAMAGE, 3),
            inv(DAMAGE, 7, { itemLocationHrid: '/item_locations/equipment' }),
            inv(GATHERING, 8),
        ];
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 9, [GATHERING]: 2 });
        expect(bar().textContent).toContain('Scroll 1 of 2: Scroll Of Damage ×5');
        expect(bar().textContent).toContain('Scroll Of Damage (9 → 5)');

        mocks.characterItems = [inv(DAMAGE, 7, { itemLocationHrid: '/item_locations/equipment' }), inv(GATHERING, 8)];
        mocks.listeners.items_updated();
        expect(bar().textContent).toContain('Scroll 2 of 2');

        mocks.characterItems = [inv(GATHERING, 6)];
        mocks.listeners.items_updated();
        await vi.runAllTimersAsync();
        expect(isScrollRunActive()).toBe(false);
        expect(bar().textContent).toContain('All planned scrolls opened.');
        expect(mocks.store.has('scrollPlanner_run_char-1')).toBe(false);
    });

    test('scrolls gained mid-run do not raise the quantity filled into Open', async () => {
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });
        // 5 owned, plan 3; then 4 more drop
        mocks.characterItems = [inv(DAMAGE, 9), inv(GATHERING, 8)];
        mocks.listeners.items_updated();
        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        planner.handleActionMenu(menu);
        expect(menu.querySelector('input').value).toBe('3');
        expect(bar().textContent).toContain('Scroll Of Damage ×3');

        // Partial opens still count down, and are saved
        mocks.characterItems = [inv(DAMAGE, 8), inv(GATHERING, 8)];
        mocks.listeners.items_updated();
        await vi.advanceTimersByTimeAsync(0);
        expect(bar().textContent).toContain('Scroll Of Damage ×2');
        expect(mocks.store.get('scrollPlanner_run_char-1').steps[0]).toMatchObject({ remaining: 2, lastOwned: 8 });
    });

    test('scrolls gained after a step is done do not bring it back', async () => {
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3, [GATHERING]: 2 });
        mocks.characterItems = [inv(DAMAGE, 2), inv(GATHERING, 8)];
        mocks.listeners.items_updated();
        expect(bar().textContent).toContain('Scroll 2 of 2');

        mocks.characterItems = [inv(DAMAGE, 12), inv(GATHERING, 8)];
        mocks.listeners.items_updated();
        expect(bar().textContent).toContain('Scroll 2 of 2: Scroll Of Gathering ×2');
        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        planner.handleActionMenu(menu);
        expect(menu.querySelector('input').value).toBe('1');
    });

    test('a resume after a gain keeps the planned quantity', async () => {
        const steps = [{ itemHrid: DAMAGE, quantity: 3, planned: 3, remaining: 2, lastOwned: 4, done: false }];
        mocks.store.set('scrollPlanner_run_char-1', { startedAt: Date.now(), steps, shortfalls: [] });
        mocks.characterItems = [inv(DAMAGE, 10)];
        await planner.initialize();
        expect(bar().textContent).toContain('Scroll Of Damage ×2');
    });

    test('an old targetCount record resumed after a gain keeps the planned quantity', async () => {
        const steps = [{ itemHrid: DAMAGE, quantity: 3, planned: 3, targetCount: 2, skipped: false }];
        mocks.store.set('scrollPlanner_run_char-1', { startedAt: Date.now(), steps });
        mocks.characterItems = [inv(DAMAGE, 9)];
        await planner.initialize();
        expect(bar().textContent).toContain('Scroll Of Damage ×3');
    });

    test('an inventory that is not loaded does not finish (and delete) the run', async () => {
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });
        mocks.characterItems = null;
        mocks.listeners.items_updated();
        await vi.runAllTimersAsync();
        expect(isScrollRunActive()).toBe(true);
        expect(mocks.store.has('scrollPlanner_run_char-1')).toBe(true);
        expect(bar().textContent).not.toContain('All planned scrolls opened.');
    });

    test('skips the current step', async () => {
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3, [GATHERING]: 2 });
        await planner.skipCurrentStep();
        expect(bar().textContent).toContain('Scroll 2 of 2');
        expect(mocks.store.get('scrollPlanner_run_char-1').steps[0].skipped).toBe(true);

        await planner.skipCurrentStep();
        await vi.runAllTimersAsync();
        expect(isScrollRunActive()).toBe(false);
        expect(bar().textContent).toContain('Skipped: Scroll Of Damage, Scroll Of Gathering');
        expect(mocks.store.has('scrollPlanner_run_char-1')).toBe(false);
    });

    test('stop clears the run, the bar, the highlight and the Auto All suppression', async () => {
        await planner.initialize();
        await planner.startRun({ [DAMAGE]: 3 });
        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        planner.handleActionMenu(menu);
        await planner.stopRun();
        expect(isScrollRunActive()).toBe(false);
        expect(bar()).toBeNull();
        expect(menu.querySelector('button').style.outline).toBe('');
        expect(mocks.store.has('scrollPlanner_run_char-1')).toBe(false);
    });

    test('a stop while the run is still being saved does not leave the record behind', async () => {
        await planner.initialize();
        let release;
        mocks.saveGate = new Promise((resolve) => {
            release = resolve;
        });
        const starting = planner.startRun({ [DAMAGE]: 3 });
        // Let startRun reach the run save (past the plan save, which shares the gate)
        release();
        mocks.saveGate = new Promise((resolve) => {
            release = resolve;
        });
        await vi.advanceTimersByTimeAsync(0);
        await planner.stopRun();
        release();
        await starting;
        expect(mocks.store.has('scrollPlanner_run_char-1')).toBe(false);
    });

    test('resumes a fresh saved run (with its shortfalls) and drops a stale one', async () => {
        const steps = [{ itemHrid: DAMAGE, quantity: 3, planned: 4, targetCount: 2, skipped: false }];
        const shortfalls = [{ itemHrid: DAMAGE, planned: 4, owned: 3 }];
        mocks.store.set('scrollPlanner_run_char-1', { startedAt: Date.now(), steps, shortfalls });
        await planner.initialize();
        expect(isScrollRunActive()).toBe(true);
        expect(bar().textContent).toContain('Scroll Of Damage (4 → 3)');
        planner.cleanup();
        expect(mocks.store.has('scrollPlanner_run_char-1')).toBe(true);

        mocks.store.set('scrollPlanner_run_char-1', { startedAt: Date.now() - 13 * 3600 * 1000, steps });
        await planner.initialize();
        expect(isScrollRunActive()).toBe(false);
        expect(mocks.store.has('scrollPlanner_run_char-1')).toBe(false);
    });

    test('a character switch during the resume read does not resume onto the new character', async () => {
        const steps = [{ itemHrid: DAMAGE, quantity: 3, planned: 3, targetCount: 2, skipped: false }];
        mocks.store.set('scrollPlanner_run_char-1', { startedAt: Date.now(), steps });
        const init = planner.initialize();
        mocks.characterId = 'char-2';
        await init;
        expect(isScrollRunActive()).toBe(false);
        expect(bar()).toBeNull();
    });

    test('a character switch while the plan saves writes no run under either character', async () => {
        await planner.initialize();
        let release;
        mocks.saveGate = new Promise((resolve) => {
            release = resolve;
        });
        const starting = planner.startRun({ [DAMAGE]: 3 });
        planner.cleanup();
        mocks.characterId = 'char-2';
        release();
        await starting;
        expect(isScrollRunActive()).toBe(false);
        expect(mocks.writes.filter(([, key]) => key.startsWith('scrollPlanner_run'))).toEqual([]);
        expect(bar()).toBeNull();
    });

    test('cleanup removes every node, listener and timer, and initialize works again', async () => {
        const clicks = buildInventory([DAMAGE]);
        await planner.initialize();
        const menu = buildMenu('Scroll Of Damage', DAMAGE);
        planner.handleActionMenu(menu);
        await planner.startRun({ [DAMAGE]: 3 });
        planner.handleActionMenu(menu);
        planner.openModal();

        planner.cleanup();
        await vi.advanceTimersByTimeAsync(500);
        expect(clicks).toEqual([]);
        expect(mocks.unregister).toHaveBeenCalled();
        expect(mocks.listeners.items_updated).toBeUndefined();
        expect(document.querySelector('.toolasha-scroll-planner-btn')).toBeNull();
        expect(document.querySelector('.toolasha-scroll-planner-modal')).toBeNull();
        expect(bar()).toBeNull();
        expect(menu.querySelector('button').style.outline).toBe('');
        expect(isScrollRunActive()).toBe(false);

        // The saved run survives the teardown and comes back on the next start
        await planner.initialize();
        expect(isScrollRunActive()).toBe(true);
        expect(mocks.listeners.items_updated).toBeTypeOf('function');
    });

    test('the modal tells "not loaded" apart from "none owned"', async () => {
        await planner.initialize();
        mocks.characterItems = null;
        planner.openModal();
        expect(document.querySelector('.toolasha-scroll-planner-modal').textContent).toContain('not loaded');
        expect(document.querySelectorAll('.toolasha-scroll-planner-row')).toHaveLength(0);

        mocks.characterItems = [];
        planner.openModal();
        const rows = document.querySelectorAll('.toolasha-scroll-planner-row');
        expect(rows).toHaveLength(3);
        expect(rows[0].textContent).toContain('Owned: 0');
    });

    test('loads the last plan into the modal, dropping items that are not scrolls', async () => {
        await planner.initialize();
        mocks.store.set('scrollPlanner_lastPlan', { [DAMAGE]: 4, '/items/nope': 9, [GATHERING]: 'x' });
        planner.openModal();
        await planner.loadLastIntoDraft();
        expect(planner.draft).toEqual({ [DAMAGE]: 4 });
        const row = document.querySelector(`.toolasha-scroll-planner-row[data-item-hrid="${DAMAGE}"]`);
        expect(row.querySelector('input').value).toBe('4');
    });

    describe('quick fill', () => {
        const modal = () => document.querySelector('.toolasha-scroll-planner-modal');
        const row = (hrid) => modal().querySelector(`.toolasha-scroll-planner-row[data-item-hrid="${hrid}"]`);
        const nameOf = (hrid) => row(hrid).querySelector('.toolasha-scroll-planner-name');
        const qtyOf = (hrid) => row(hrid).querySelector('input').value;
        const total = () => modal().textContent.match(/Total: (\d+)/)[1];
        const setN = (value) => {
            const input = modal().querySelector('.toolasha-scroll-planner-quickfill input');
            input.value = value;
            input.dispatchEvent(new Event('input'));
        };
        const type = (hrid, value) => {
            const input = row(hrid).querySelector('input');
            input.value = value;
            input.dispatchEvent(new Event('input'));
        };

        beforeEach(async () => {
            await planner.initialize();
            planner.openModal();
        });

        test('clicking names sets them to N, and again clears them; Total follows', () => {
            setN('30');
            nameOf(DAMAGE).click();
            nameOf(GATHERING).click();
            expect([qtyOf(DAMAGE), qtyOf(GATHERING)]).toEqual(['30', '30']);
            expect(total()).toBe('60');
            expect(nameOf(DAMAGE).getAttribute('aria-pressed')).toBe('true');
            expect(planner.draft).toEqual({ [DAMAGE]: 30, [GATHERING]: 30 });

            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('');
            expect(nameOf(DAMAGE).getAttribute('aria-pressed')).toBe('false');
            expect(total()).toBe('30');
        });

        test('changing N moves the selected rows, but not one edited by hand', () => {
            setN('30');
            nameOf(DAMAGE).click();
            nameOf(GATHERING).click();
            type(GATHERING, '7');
            expect(nameOf(GATHERING).getAttribute('aria-pressed')).toBe('false');

            setN('10');
            expect([qtyOf(DAMAGE), qtyOf(GATHERING), qtyOf(WISDOM)]).toEqual(['10', '7', '']);
            expect(total()).toBe('17');
        });

        test('All on a selected row counts as a hand edit', () => {
            setN('30');
            nameOf(DAMAGE).click();
            [...row(DAMAGE).querySelectorAll('button')].find((b) => b.textContent === 'All').click();
            setN('10');
            expect(qtyOf(DAMAGE)).toBe('5');
        });

        test('with N empty, clicking a name does nothing', () => {
            type(DAMAGE, '4');
            nameOf(DAMAGE).click();
            nameOf(GATHERING).click();
            expect([qtyOf(DAMAGE), qtyOf(GATHERING)]).toEqual(['4', '']);
            expect(total()).toBe('4');

            setN('0');
            nameOf(GATHERING).click();
            expect(qtyOf(GATHERING)).toBe('');
        });

        test('the names are buttons, so the keyboard reaches them', () => {
            expect(nameOf(DAMAGE).tagName).toBe('BUTTON');
            expect(nameOf(DAMAGE).type).toBe('button');
            expect(nameOf(DAMAGE).style.cursor).toBe('pointer');
        });

        test('a quick-filled plan starts like a typed one, over-owned clamped with the note', async () => {
            setN('6');
            nameOf(DAMAGE).click();
            await [...modal().querySelectorAll('button')].find((b) => b.textContent === 'Start').click();
            await vi.advanceTimersByTimeAsync(0);
            expect(bar().textContent).toContain('Scroll Of Damage ×5');
            expect(bar().textContent).toContain('Scroll Of Damage (6 → 5)');
        });
    });

    describe('skill icons, from the game data', () => {
        // The skills each scroll's buff is usable in, as measured on the test server (2026-10-29)
        const SKILL_ORDER = [
            'milking',
            'foraging',
            'woodcutting',
            'cheesesmithing',
            'crafting',
            'tailoring',
            'cooking',
            'brewing',
            'alchemy',
            'enhancing',
            'combat',
        ];
        const NON_COMBAT_GATHER_PRODUCE = [
            'alchemy',
            'brewing',
            'cheesesmithing',
            'cooking',
            'crafting',
            'foraging',
            'milking',
            'tailoring',
            'woodcutting',
        ];
        const BUFFS = {
            action_speed: [...NON_COMBAT_GATHER_PRODUCE, 'enhancing'],
            attack_speed: ['combat'],
            cast_speed: ['combat'],
            combat_drop: ['combat'],
            critical_rate: ['combat'],
            damage: ['combat'],
            efficiency: NON_COMBAT_GATHER_PRODUCE,
            gathering: ['foraging', 'milking', 'woodcutting'],
            processing: ['foraging', 'milking', 'woodcutting'],
            gourmet: ['brewing', 'cooking'],
            rare_find: SKILL_ORDER,
            wisdom: SKILL_ORDER,
        };
        const seal = (buff) => `/items/seal_of_${buff}`;

        function gameData({ withBuffs = true } = {}) {
            const itemDetailMap = {};
            Object.keys(BUFFS).forEach((buff, index) => {
                const words = buff.split('_').map((w) => w[0].toUpperCase() + w.slice(1));
                itemDetailMap[seal(buff)] = {
                    hrid: seal(buff),
                    name: `Scroll Of ${words.join(' ')}`,
                    categoryHrid: '/item_categories/scroll',
                    isOpenable: true,
                    sortIndex: index,
                    scrollDetail: { personalBuffTypeHrid: `/personal_buff_types/${buff}` },
                };
            });
            const personalBuffTypeDetailMap = {};
            for (const [buff, skills] of Object.entries(BUFFS)) {
                personalBuffTypeDetailMap[`/personal_buff_types/${buff}`] = {
                    usableInActionTypeMap: Object.fromEntries(skills.map((k) => [`/action_types/${k}`, true])),
                };
            }
            const actionTypeDetailMap = Object.fromEntries(
                SKILL_ORDER.map((k, i) => [
                    `/action_types/${k}`,
                    { hrid: `/action_types/${k}`, name: k[0].toUpperCase() + k.slice(1), sortIndex: i + 1 },
                ])
            );
            return withBuffs
                ? { itemDetailMap, personalBuffTypeDetailMap, actionTypeDetailMap }
                : { itemDetailMap, actionTypeDetailMap };
        }

        const modal = () => document.querySelector('.toolasha-scroll-planner-modal');
        const skillButton = (skill) =>
            modal().querySelector(`.toolasha-scroll-planner-skill[data-action-type="/action_types/${skill}"]`);
        const row = (buff) => modal().querySelector(`.toolasha-scroll-planner-row[data-item-hrid="${seal(buff)}"]`);
        const selected = () =>
            Object.keys(BUFFS).filter(
                (buff) =>
                    row(buff).querySelector('.toolasha-scroll-planner-name').getAttribute('aria-pressed') === 'true'
            );
        const setN = (value) => {
            const input = modal().querySelector('.toolasha-scroll-planner-quickfill input');
            input.value = value;
            input.dispatchEvent(new Event('input'));
        };

        beforeEach(async () => {
            mocks.clientData = gameData();
            mocks.characterItems = Object.keys(BUFFS).map((buff) => inv(seal(buff), 50));
            await planner.initialize();
            planner.openModal();
        });

        test('one icon per skill any scroll covers, in the game order, named in the tooltip', () => {
            const buttons = [...modal().querySelectorAll('.toolasha-scroll-planner-skill')];
            expect(buttons.map((b) => b.dataset.actionType)).toEqual(SKILL_ORDER.map((k) => `/action_types/${k}`));
            expect(skillButton('milking').title).toBe('Milking');
        });

        test('Combat selects the five combat scrolls plus wisdom and rare find, at N', () => {
            setN('30');
            skillButton('combat').click();
            expect(selected().sort()).toEqual(
                ['attack_speed', 'cast_speed', 'combat_drop', 'critical_rate', 'damage', 'rare_find', 'wisdom'].sort()
            );
            expect(row('damage').querySelector('input').value).toBe('30');
            expect(modal().textContent).toContain('Total: 210');
            expect(skillButton('combat').getAttribute('aria-pressed')).toBe('true');
        });

        test('Milking selects gathering, processing, efficiency, action speed, wisdom and rare find', () => {
            setN('30');
            skillButton('milking').click();
            expect(selected().sort()).toEqual(
                ['action_speed', 'efficiency', 'gathering', 'processing', 'rare_find', 'wisdom'].sort()
            );
        });

        test('a skill pressed again deselects its scrolls; one short of all selects the missing ones', () => {
            setN('30');
            row('gourmet').querySelector('.toolasha-scroll-planner-name').click();
            skillButton('milking').click();
            skillButton('milking').click();
            // Gourmet was picked by name and Milking does not cover it: it stays
            expect(selected()).toEqual(['gourmet']);
            expect(row('wisdom').querySelector('input').value).toBe('');

            // Select Milking, drop one of its scrolls by name, press Milking: only that one comes back
            skillButton('milking').click();
            row('wisdom').querySelector('.toolasha-scroll-planner-name').click();
            expect(skillButton('milking').getAttribute('aria-pressed')).toBe('false');
            skillButton('milking').click();
            expect(selected().sort()).toEqual(
                ['action_speed', 'efficiency', 'gathering', 'gourmet', 'processing', 'rare_find', 'wisdom'].sort()
            );
        });

        test('with N empty a skill press says what is missing and selects nothing', () => {
            skillButton('combat').click();
            expect(selected()).toEqual([]);
            expect(modal().querySelector('.toolasha-scroll-planner-skill-hint').textContent).toContain(
                'Open N of each'
            );
            setN('5');
            skillButton('combat').click();
            expect(modal().querySelector('.toolasha-scroll-planner-skill-hint').textContent).toBe('');
        });

        test('rows show their skills: a word label for the broad scrolls, icons for the rest', () => {
            const cell = (buff) => row(buff).querySelector('.toolasha-scroll-planner-row-skills');
            expect(cell('wisdom').textContent).toBe('All skills');
            expect(cell('rare_find').textContent).toBe('All skills');
            expect(cell('action_speed').textContent).toBe('All non-combat');
            expect(cell('efficiency').textContent).toBe('All non-combat except Enhancing');
            expect(cell('gathering').textContent).toBe('');
            expect(cell('gathering').children).toHaveLength(3);
            expect(cell('gathering').title).toBe('Milking, Foraging, Woodcutting');
            expect(cell('damage').children).toHaveLength(1);
        });

        test('Combat is drawn from the misc sheet, every other skill from the skills sheet', () => {
            // The sheets as the game's own nav has drawn them
            const nav = document.createElement('div');
            nav.innerHTML =
                '<svg><use href="/static/media/misc_sprite.1a2b.svg#combat"></use></svg>' +
                '<svg><use href="/static/media/skills_sprite.3c4d.svg#milking"></use></svg>';
            document.body.appendChild(nav);
            resetSpriteSheetCache();
            planner.closeModal();
            planner.openModal();
            try {
                const href = (el) => el.querySelector('use')?.getAttribute('href');
                expect(href(skillButton('combat'))).toBe('/static/media/misc_sprite.1a2b.svg#combat');
                expect(href(skillButton('milking'))).toBe('/static/media/skills_sprite.3c4d.svg#milking');
                const damageIcon = row('damage').querySelector('.toolasha-scroll-planner-row-skills');
                expect(href(damageIcon)).toBe('/static/media/misc_sprite.1a2b.svg#combat');
            } finally {
                resetSpriteSheetCache();
            }
        });

        test('every row lays out on the same fixed columns, so the name box is one width', () => {
            const rows = [...modal().querySelectorAll('.toolasha-scroll-planner-row')];
            expect(rows).toHaveLength(12);
            const templates = new Set(rows.map((r) => r.style.gridTemplateColumns));
            expect(templates.size).toBe(1);
            expect([...templates][0]).toMatch(/^172px 150px /);
            for (const r of rows) {
                expect(r.style.display).toBe('grid');
                // name, skills, Owned, quantity, time, All — one cell per column, even with no icons
                expect(r.children).toHaveLength(6);
                const name = r.querySelector('.toolasha-scroll-planner-name');
                expect(name.style.width).toBe('100%');
                expect(name.style.textOverflow).toBe('ellipsis');
            }
        });

        test('a narrow-screen sheet puts the skills on a second line, and goes with the modal', () => {
            const sheet = modal().querySelector('style');
            expect(sheet.textContent).toContain('@media (max-width: 768px)');
            expect(sheet.textContent).toMatch(
                /\.toolasha-scroll-planner-row \{\s*grid-template-columns: minmax\(0, 1fr\) auto auto auto auto !important/
            );
            expect(sheet.textContent).toMatch(/row-skills \{\s*grid-row: 2; grid-column: 1 \/ -1;\s*flex-wrap: wrap/);
            // Every row still has the six cells the sheet and the desktop columns expect
            for (const r of modal().querySelectorAll('.toolasha-scroll-planner-row')) {
                expect(r.children).toHaveLength(6);
                expect(
                    r.children[1].matches(
                        '.toolasha-scroll-planner-row-skills, .toolasha-scroll-planner-row-skills-empty'
                    )
                ).toBe(true);
            }
            planner.closeModal();
            expect(document.querySelector('.toolasha-scroll-planner-modal')).toBeNull();
            expect(document.querySelector('style')).toBeNull();
        });

        test('the clear button after the skills empties every row and the selection, keeping N', () => {
            setN('30');
            skillButton('combat').click();
            const typed = row('gourmet').querySelector('input');
            typed.value = '4';
            typed.dispatchEvent(new Event('input'));
            const clearAll = modal().querySelector('.toolasha-scroll-planner-clear-all');
            expect(clearAll.previousElementSibling).toBe(skillButton('combat'));
            expect(clearAll.title).toBe('Clear all');

            clearAll.click();
            expect(selected()).toEqual([]);
            expect(Object.keys(BUFFS).map((buff) => row(buff).querySelector('input').value)).toEqual(
                Object.keys(BUFFS).map(() => '')
            );
            expect(planner.draft).toEqual({});
            expect(modal().textContent).toContain('Total: 0');
            expect(skillButton('combat').getAttribute('aria-pressed')).toBe('false');
            expect(modal().querySelector('.toolasha-scroll-planner-quickfill input').value).toBe('30');

            // N still works straight away
            skillButton('combat').click();
            expect(row('damage').querySelector('input').value).toBe('30');
        });

        test('without the buff data there are no icons and the rest still works', () => {
            planner.closeModal();
            mocks.clientData = gameData({ withBuffs: false });
            planner.openModal();
            expect(modal().querySelector('.toolasha-scroll-planner-skill')).toBeNull();
            expect(modal().querySelector('.toolasha-scroll-planner-row-skills')).toBeNull();
            setN('4');
            row('damage').querySelector('.toolasha-scroll-planner-name').click();
            expect(modal().textContent).toContain('Total: 4');
        });
    });

    describe('openWithSelection (the way in from the action panel chips)', () => {
        const modal = () => document.querySelector('.toolasha-scroll-planner-modal');
        const row = (hrid) => modal().querySelector(`.toolasha-scroll-planner-row[data-item-hrid="${hrid}"]`);
        const nameOf = (hrid) => row(hrid).querySelector('.toolasha-scroll-planner-name');
        const qtyOf = (hrid) => row(hrid).querySelector('input').value;
        const setN = (value) => {
            const field = modal().querySelector('.toolasha-scroll-planner-quickfill input');
            field.value = value;
            field.dispatchEvent(new Event('input'));
        };

        test('is not active before initialize, with the setting off, or after cleanup, and opens nothing', async () => {
            expect(planner.isRunning()).toBe(false);
            expect(planner.openWithSelection([DAMAGE])).toBe(false);

            mocks.settings.scrollPlanner = false;
            await planner.initialize();
            expect(planner.isRunning()).toBe(false);
            expect(planner.openWithSelection([DAMAGE])).toBe(false);
            expect(modal()).toBeNull();

            mocks.settings.scrollPlanner = true;
            await planner.initialize();
            expect(planner.isRunning()).toBe(true);
            planner.cleanup();
            expect(planner.isRunning()).toBe(false);
            expect(planner.openWithSelection([DAMAGE])).toBe(false);
            expect(modal()).toBeNull();
        });

        test('opens the window with that scroll selected and no quantity: nothing is planned or pressed', async () => {
            await planner.initialize();

            expect(planner.openWithSelection([GATHERING])).toBe(true);

            expect(nameOf(GATHERING).getAttribute('aria-pressed')).toBe('true');
            expect(nameOf(DAMAGE).getAttribute('aria-pressed')).toBe('false');
            expect(qtyOf(GATHERING)).toBe('');
            expect(planner.draft).toEqual({});
            expect(modal().textContent).toContain('highlighted scrolls are filled in');
            // No run, no click on any inventory tile, no write
            expect(planner.run).toBeNull();
            expect(bar()).toBeNull();
            expect(mocks.writes).toEqual([]);
            expect(isScrollRunActive()).toBe(false);
        });

        test('typing N then fills the selected scroll, as if its name had been pressed', async () => {
            await planner.initialize();
            planner.openWithSelection([GATHERING]);

            setN('3');

            expect(qtyOf(GATHERING)).toBe('3');
            expect(qtyOf(DAMAGE)).toBe('');
            expect(planner.draft).toEqual({ [GATHERING]: 3 });
        });

        test('with the window already open, the draft, typed N and quantities stay and the scroll joins', async () => {
            await planner.initialize();
            planner.openModal();
            setN('2');
            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('2');

            expect(planner.openWithSelection([WISDOM])).toBe(true);

            expect(document.querySelectorAll('.toolasha-scroll-planner-modal')).toHaveLength(1);
            expect(qtyOf(DAMAGE)).toBe('2');
            expect(qtyOf(WISDOM)).toBe('2');
            expect(nameOf(WISDOM).getAttribute('aria-pressed')).toBe('true');
            expect(modal().querySelector('.toolasha-scroll-planner-quickfill input').value).toBe('2');
            expect(planner.draft).toEqual({ [DAMAGE]: 2, [WISDOM]: 2 });
        });

        test('a quantity typed by hand in an open window survives', async () => {
            await planner.initialize();
            planner.openModal();
            const input = row(GATHERING).querySelector('input');
            input.value = '7';
            input.dispatchEvent(new Event('input'));

            planner.openWithSelection([DAMAGE]);

            expect(qtyOf(GATHERING)).toBe('7');
        });

        test('ignores scrolls the planner has no row for, and opens nothing when none is left', async () => {
            await planner.initialize();

            expect(planner.openWithSelection(['/items/cheese', '/items/nope'])).toBe(false);
            expect(modal()).toBeNull();
            expect(planner.openWithSelection([])).toBe(false);
            expect(planner.openWithSelection(undefined)).toBe(false);

            expect(planner.openWithSelection(['/items/cheese', DAMAGE])).toBe(true);
            expect(nameOf(DAMAGE).getAttribute('aria-pressed')).toBe('true');
        });

        test('no scroll data yet: no window', async () => {
            await planner.initialize();
            mocks.clientData = { itemDetailMap: {} };

            expect(planner.openWithSelection([DAMAGE])).toBe(false);
            expect(modal()).toBeNull();
        });

        test('inventory not loaded: the window says so, as it does from the menu', async () => {
            await planner.initialize();
            mocks.characterItems = null;

            expect(planner.openWithSelection([DAMAGE])).toBe(true);

            expect(modal().textContent).toContain('not loaded');
        });

        test('during a guided run the window still opens and the run is untouched', async () => {
            buildInventory([DAMAGE]);
            await planner.initialize();
            await planner.startRun({ [DAMAGE]: 2 });
            const run = planner.run;

            expect(planner.openWithSelection([GATHERING])).toBe(true);

            expect(planner.run).toBe(run);
            expect(isScrollRunActive()).toBe(true);
        });

        test('the menu button still opens the window with nothing selected', async () => {
            await planner.initialize();
            const menu = buildMenu('Scroll Of Damage', DAMAGE);
            planner.handleActionMenu(menu);

            menu.querySelector('.toolasha-scroll-planner-btn').click();

            expect(nameOf(DAMAGE).getAttribute('aria-pressed')).toBe('false');
            expect(modal().textContent).not.toContain('highlighted scrolls');
        });
    });

    test('says when there is no last plan', async () => {
        await planner.initialize();
        planner.openModal();
        await planner.loadLastIntoDraft();
        expect(document.querySelector('.toolasha-scroll-planner-modal').textContent).toContain(
            'No previous plan saved yet.'
        );
    });

    describe('time: hours, top up, and how long each count lasts', () => {
        const modal = () => document.querySelector('.toolasha-scroll-planner-modal');
        const row = (hrid) => modal().querySelector(`.toolasha-scroll-planner-row[data-item-hrid="${hrid}"]`);
        const nameOf = (hrid) => row(hrid).querySelector('.toolasha-scroll-planner-name');
        const qtyOf = (hrid) => row(hrid).querySelector('input').value;
        const lasts = (hrid) => row(hrid).querySelector('.toolasha-scroll-planner-lasts').textContent;
        const runningOf = (hrid) => row(hrid).querySelector('.toolasha-scroll-planner-running').textContent;
        const setN = (value) => {
            const input = modal().querySelector('.toolasha-scroll-planner-quickfill input');
            input.value = value;
            input.dispatchEvent(new Event('input'));
        };
        const setUnit = (unit) => {
            const select = modal().querySelector('.toolasha-scroll-planner-unit');
            select.value = unit;
            select.dispatchEvent(new Event('change'));
        };
        const typeQty = (hrid, value) => {
            const input = row(hrid).querySelector('input');
            input.value = value;
            input.dispatchEvent(new Event('input'));
        };
        const NOW = Date.parse('2026-12-03T17:00:00.000Z');
        // Live shape: personal_buffs_updated's characterBuffs; buff duration in nanoseconds
        const buff = (hrid, expiresAt, characterID = 'char-1') => ({ characterID, hrid, expiresAt });

        beforeEach(async () => {
            vi.setSystemTime(NOW);
            mocks.clientData = {
                itemDetailMap: {
                    ...ITEM_DETAIL_MAP,
                    [DAMAGE]: {
                        ...ITEM_DETAIL_MAP[DAMAGE],
                        scrollDetail: { personalBuffTypeHrid: '/personal_buff_types/damage' },
                    },
                    [GATHERING]: {
                        ...ITEM_DETAIL_MAP[GATHERING],
                        scrollDetail: { personalBuffTypeHrid: '/personal_buff_types/gathering' },
                    },
                },
                personalBuffTypeDetailMap: {
                    '/personal_buff_types/damage': { buff: { duration: 1800000000000 } },
                    '/personal_buff_types/gathering': { buff: { duration: 3600000000000 } },
                },
            };
            mocks.characterItems = [inv(DAMAGE, 415), inv(GATHERING, 3), inv(WISDOM, 50)];
            await planner.initialize();
            planner.openModal();
        });

        test('hours mode: ceil of N hours over each scroll length, capped at owned', () => {
            setUnit('hours');
            setN('2');
            nameOf(DAMAGE).click();
            nameOf(GATHERING).click();
            expect(qtyOf(DAMAGE)).toBe('4');
            expect(qtyOf(GATHERING)).toBe('2');
            setN('10');
            expect(qtyOf(GATHERING)).toBe('3'); // 10 needed, 3 owned
            expect(qtyOf(DAMAGE)).toBe('20');
        });

        test('hours mode takes fractions and rounds up', () => {
            setUnit('hours');
            setN('1.25');
            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('3'); // 2.5 -> 3
            setN('0.1');
            expect(qtyOf(DAMAGE)).toBe('1');
        });

        test('empty or zero N changes nothing; unknown length leaves the row alone', () => {
            setUnit('hours');
            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('');
            setN('0');
            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('');
            setN('2');
            nameOf(WISDOM).click(); // no scrollDetail: unknown length
            expect(qtyOf(WISDOM)).toBe('');
            expect(nameOf(WISDOM).getAttribute('aria-pressed')).toBe('false');
            expect(lasts(WISDOM)).toBe('');
        });

        test('switching units back re-reads N for the selected rows', () => {
            setN('2');
            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('2');
            setUnit('hours');
            expect(qtyOf(DAMAGE)).toBe('4');
            setUnit('scrolls');
            expect(qtyOf(DAMAGE)).toBe('2');
        });

        test('every row says how long its count lasts, live, in both modes', () => {
            expect(lasts(DAMAGE)).toBe('');
            typeQty(DAMAGE, '3');
            expect(lasts(DAMAGE)).toBe('1h 30m');
            typeQty(DAMAGE, '1');
            expect(lasts(DAMAGE)).toBe('30m');
            row(GATHERING).querySelector('button:last-child').click(); // All: 3 x 1h
            expect(lasts(GATHERING)).toBe('3h');
            typeQty(DAMAGE, '0');
            expect(lasts(DAMAGE)).toBe('');
            setUnit('hours');
            setN('2');
            nameOf(DAMAGE).click();
            expect(lasts(DAMAGE)).toBe('2h');
        });

        test('the total line shows how long each row lasts: one length, or the range when rows differ', () => {
            typeQty(DAMAGE, '4');
            expect(modal().textContent).toContain('Total: 4 scrolls · 2h each row');
            row(GATHERING).querySelector('button:last-child').click();
            expect(modal().textContent).toContain('Total: 7 scrolls · 2h–3h each row');
        });

        test('top up: none running asks for the whole target', () => {
            setUnit('topup');
            setN('2');
            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('4');
            expect(runningOf(DAMAGE)).toBe('');
        });

        test('top up: a running buff covers part of the target', () => {
            mocks.characterData = { characterBuffs: [buff('/personal_buff_types/damage', '2026-12-03T17:45:00.000Z')] };
            planner.openModal();
            expect(runningOf(DAMAGE)).toBe('running 45m');
            setUnit('topup');
            setN('2');
            nameOf(DAMAGE).click();
            expect(qtyOf(DAMAGE)).toBe('3'); // 75 min still to cover, 30 min each
        });

        test('top up: already past the target gives 0; an expired buff counts as none', () => {
            mocks.characterData = {
                characterBuffs: [
                    buff('/personal_buff_types/damage', '2026-12-03T19:00:00.000Z'),
                    buff('/personal_buff_types/gathering', '2026-12-03T16:00:00.000Z'),
                ],
            };
            planner.openModal();
            setUnit('topup');
            setN('2');
            nameOf(DAMAGE).click();
            nameOf(GATHERING).click();
            expect(qtyOf(DAMAGE)).toBe('');
            expect(qtyOf(GATHERING)).toBe('2'); // expired: the full 2 h of 1 h scrolls
            expect(runningOf(GATHERING)).toBe('');
        });

        test("top up ignores another character's buff and an unparseable expiry", () => {
            mocks.characterData = {
                characterBuffs: [
                    buff('/personal_buff_types/damage', '2026-12-03T19:00:00.000Z', 'char-2'),
                    buff('/personal_buff_types/gathering', 'garbage'),
                ],
            };
            planner.openModal();
            setUnit('topup');
            setN('1');
            nameOf(DAMAGE).click();
            nameOf(GATHERING).click();
            expect(qtyOf(DAMAGE)).toBe('2');
            expect(qtyOf(GATHERING)).toBe('1');
        });

        test('top up is capped at owned', () => {
            setUnit('topup');
            setN('24');
            nameOf(GATHERING).click();
            expect(qtyOf(GATHERING)).toBe('3');
        });

        test('running labels follow personal_buffs_updated and the listener goes on cleanup', () => {
            expect(runningOf(DAMAGE)).toBe('');
            mocks.characterData = { characterBuffs: [buff('/personal_buff_types/damage', '2026-12-03T17:30:00.000Z')] };
            mocks.listeners.personal_buffs_updated();
            expect(runningOf(DAMAGE)).toBe('running 30m');
            planner.cleanup();
            expect(mocks.listeners.personal_buffs_updated).toBeUndefined();
        });

        test('top up: a scroll opened by hand recounts rows following N, not rows set by hand', () => {
            setUnit('topup');
            setN('2');
            nameOf(DAMAGE).click();
            nameOf(GATHERING).click();
            expect(qtyOf(DAMAGE)).toBe('4');
            expect(qtyOf(GATHERING)).toBe('2');
            typeQty(GATHERING, '3'); // set by hand: stops following N

            mocks.characterData = {
                characterBuffs: [
                    buff('/personal_buff_types/damage', '2026-12-03T17:30:00.000Z'),
                    buff('/personal_buff_types/gathering', '2026-12-03T18:00:00.000Z'),
                ],
            };
            mocks.listeners.personal_buffs_updated();

            expect(qtyOf(DAMAGE)).toBe('3'); // 90 min left to cover, 30 min each
            expect(qtyOf(GATHERING)).toBe('3');
        });

        test('an inventory change refreshes Owned and the cap; rows following N refill, typed rows keep', () => {
            const owned = (hrid) => row(hrid).querySelector('.toolasha-scroll-planner-owned').textContent;
            setUnit('hours');
            setN('2');
            nameOf(DAMAGE).click(); // 4 needed, 415 owned
            nameOf(GATHERING).click(); // 2 needed, 3 owned
            typeQty(DAMAGE, '7'); // set by hand: stops following N
            expect(qtyOf(GATHERING)).toBe('2');

            // Two Seals of Gathering opened by hand: 1 left, below what N needs
            mocks.characterItems = [inv(DAMAGE, 3), inv(GATHERING, 1), inv(WISDOM, 50)];
            mocks.listeners.items_updated();

            expect(owned(GATHERING)).toBe('Owned: 1');
            expect(owned(DAMAGE)).toBe('Owned: 3');
            expect(qtyOf(GATHERING)).toBe('1'); // follows N, capped at the new count
            expect(qtyOf(DAMAGE)).toBe('7'); // typed value kept
            expect(row(DAMAGE).querySelector('input').style.borderColor).not.toBe('rgb(85, 85, 85)'); // over-owned flagged

            // The count comes back up: the following row's cap lifts again
            mocks.characterItems = [inv(DAMAGE, 3), inv(GATHERING, 5), inv(WISDOM, 50)];
            mocks.listeners.items_updated();
            expect(owned(GATHERING)).toBe('Owned: 5');
            expect(qtyOf(GATHERING)).toBe('2');
        });

        test('scrolls and hours modes keep their counts when a buff changes', () => {
            setUnit('hours');
            setN('2');
            nameOf(DAMAGE).click();
            mocks.characterData = { characterBuffs: [buff('/personal_buff_types/damage', '2026-12-03T17:30:00.000Z')] };
            mocks.listeners.personal_buffs_updated();
            expect(qtyOf(DAMAGE)).toBe('4');
        });

        test('the unit is remembered; an older build or plan without it means scrolls', async () => {
            setUnit('topup');
            await Promise.resolve();
            expect(mocks.store.get('scrollPlanner_quickUnit')).toBe('topup');
            expect(mocks.store.has('scrollPlanner_lastPlan')).toBe(false); // the plan's shape is untouched
            planner.cleanup();
            planner = new ScrollPlanner();
            await planner.initialize();
            planner.openModal();
            expect(modal().querySelector('.toolasha-scroll-planner-unit').value).toBe('topup');

            planner.cleanup();
            mocks.store.set('scrollPlanner_quickUnit', 'hours');
            planner = new ScrollPlanner();
            await planner.initialize();
            planner.openModal();
            expect(modal().querySelector('.toolasha-scroll-planner-unit').value).toBe('hours');

            planner.cleanup();
            mocks.store.delete('scrollPlanner_quickUnit');
            mocks.store.set('scrollPlanner_lastPlan', { [DAMAGE]: 2 });
            planner = new ScrollPlanner();
            await planner.initialize();
            planner.openModal();
            expect(modal().querySelector('.toolasha-scroll-planner-unit').value).toBe('scrolls');
        });
    });
});
