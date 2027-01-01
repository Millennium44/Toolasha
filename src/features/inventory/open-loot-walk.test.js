/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 'c1',
    inventory: [],
    details: {},
    drops: {},
    locked: new Set(),
    favorite: new Set(),
    dmHandlers: new Map(),
    wsHandlers: new Map(),
    prices: {},
    calculator: null,
    ironCow: false,
    otherWalk: { active: false },
    walk: null,
    closedOpenings: 0,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, fn) => {
            const set = state.dmHandlers.get(event) || new Set();
            set.add(fn);
            state.dmHandlers.set(event, set);
        },
        off: (event, fn) => state.dmHandlers.get(event)?.delete(fn),
        getCurrentCharacterId: () => state.charId,
        getInventory: () => state.inventory,
        getItemDetails: (hrid) => state.details[hrid] || null,
        getInitClientData: () => ({ itemDetailMap: state.details, openableLootDropMap: state.drops }),
        isItemLocked: (hrid) => state.locked.has(hrid),
        isItemFavorite: (hrid) => state.favorite.has(hrid),
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, fn) => {
            const set = state.wsHandlers.get(event) || new Set();
            set.add(fn);
            state.wsHandlers.set(event, set);
        },
        off: (event, fn) => state.wsHandlers.get(event)?.delete(fn),
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { priceVersion: 0, on: () => {}, off: () => {} } }));
vi.mock('../../core/storage.js', () => ({ default: { get: async () => null, set: async () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback = null) => fallback, Z_FLOATING_PANEL: 1100 },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('./inventory-sort.js', () => ({ default: {} }));
vi.mock('./inventory-badge-manager.js', () => ({ default: {} }));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../utils/key-cost.js', () => ({
    getKeyCostInfo: (hrid) => ({ unitCost: state.prices[hrid]?.ask || null, estimated: false }),
}));
vi.mock('../alchemy/transmute-queue-game.js', () => ({
    canRemoveCatalyst: () => false,
    removeCatalyst: () => false,
    isDisabledButton: (button) => button.disabled || button.className.includes('Mui-disabled'),
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPrices: (hrid) => state.prices[hrid] || null,
}));
vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => state.ironCow,
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => state.calculator,
    openLootWalk: () => state.walk,
    treasureTracker: () => ({ closeOpening: () => state.closedOpenings++ }),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));
vi.mock('../alchemy/transmute-queue-walk.js', () => ({ default: state.otherWalk, ACCEPT_TIMEOUT_MS: 4000 }));
vi.mock('../crafting-plan/crafting-plan-walk.js', () => ({ default: { active: false } }));

import walk, { PANEL_ID, SUMMARY_MS, sellsForMore } from './open-loot-walk.js';
import { classifyLootEntries, hasOpenableEntry } from '../../utils/open-loot-items.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import CustomTabsUI from './custom-tabs/custom-tabs-ui.js';

state.walk = walk;

const SMALL = '/items/small_treasure_chest';
const BIG = '/items/large_treasure_chest';
const CHIM = '/items/chimerical_chest';
const KEY = '/items/chimerical_chest_key';
const SEAL = '/items/seal_of_wisdom';
const GIFT = '/items/purples_gift';
const BAG = '/items/bag_of_10_cowbells';
const CHEESE = '/items/cheese';

const loot = (name, extra = {}) => ({
    name,
    isOpenable: true,
    isTradable: true,
    categoryHrid: '/item_categories/loot',
    ...extra,
});
const DETAILS = {
    [SMALL]: loot('Small Treasure Chest'),
    [BIG]: loot('Large Treasure Chest'),
    [CHIM]: loot('Chimerical Chest', { openKeyItemHrid: KEY }),
    [KEY]: { name: 'Chimerical Chest Key', categoryHrid: '/item_categories/key' },
    [GIFT]: loot("Purple's Gift", { isTradable: false }),
    [BAG]: loot('Bag Of 10 Cowbells'),
    [SEAL]: { name: 'Scroll Of Wisdom', isOpenable: true, categoryHrid: '/item_categories/scroll' },
    [CHEESE]: { name: 'Cheese', categoryHrid: '/item_categories/food' },
};

const stack = (itemHrid, count) => ({
    itemHrid,
    count,
    itemLocationHrid: '/item_locations/inventory',
    enhancementLevel: 0,
});
const hold = (map) => {
    state.inventory = Object.entries(map).map(([hrid, count]) => stack(hrid, count));
};

const icon = (hrid) => `<svg><use href="/items_sprite.svg#${hrid.split('/').pop()}"></use></svg>`;

/** Every call of the game's own Open handler, and every message the "server" would get from it */
let presses = [];
/** DOM clicks on an Open button: an untrusted click the game refuses, so there must be none */
let domClicks = 0;
/** Label a menu's Open button by hrid, to draw a translated or keyed client */
let openLabel;
/** The name a popup prints, to draw a translated client */
let menuName;
/** A handler that throws after sending */
let handlerThrows = false;

const menus = () => [...document.querySelectorAll('[class*="Item_actionMenu"]')];
const closeMenus = () => menus().forEach((menu) => menu.remove());

/** The item popup as the game draws it (measured 2026-12-26: a name and no icon): amount box, "1", "All", then Open */
function buildMenu(hrid) {
    // Opening another tile does not take an earlier popup down (seen live: five stacked)
    const held = state.inventory.find((item) => item.itemHrid === hrid)?.count || 0;
    for (const tile of document.querySelectorAll('[class*="Item_item__x"]')) {
        tile.classList.toggle('Item_selected__x', tile.innerHTML.includes(`#${hrid.split('/').pop()}"`));
    }
    const menu = document.createElement('div');
    menu.className = 'Item_actionMenu__x';
    menu.innerHTML = `
        <div class="Item_itemInfo__x"><span class="Item_count__x">${held}</span><span class="Item_name__x"> ${menuName(hrid)} </span><span class="Item_enhancementLevel__x"></span></div>
        <div class="Item_amountInputContainer__x"><input value="${held}">
            <div><button class="Button_button__x">1</button><button class="Button_button__x">All</button></div>
        </div>
        <button class="Button_button__x open"></button>
        <button class="Button_button__x Button_sell__x">Sell For ${held} Coins</button>
        <button class="Button_button__x mwi-dictionary">View 3</button>
    `;
    const input = menu.querySelector('input');
    const open = menu.querySelector('.open');
    const draw = () => (open.textContent = openLabel(hrid, Number(input.value)));
    draw();
    input.addEventListener('input', draw);
    open.addEventListener('click', () => domClicks++);
    open._onClick = () => {
        presses.push({ hrid, count: Number(input.value) });
        if (handlerThrows) throw new Error('after send');
    };
    document.body.appendChild(menu);
    return menu;
}

/** Inventory tiles whose click opens the popup */
function buildInventory(hrids) {
    const inventory = document.createElement('div');
    inventory.className = 'Inventory_items__x';
    for (const hrid of hrids) {
        const tile = document.createElement('div');
        tile.className = 'Item_itemContainer__x';
        tile.innerHTML = `<div class="Item_item__x">${icon(hrid)}</div>`;
        tile.firstElementChild.addEventListener('click', () => buildMenu(hrid));
        inventory.appendChild(tile);
    }
    document.body.appendChild(inventory);
}

function buildLootModal() {
    const modal = document.createElement('div');
    modal.className = 'Modal_modalContainer__x';
    modal.innerHTML = `<div class="Inventory_modalContent__x"><div class="Modal_closeButton__x">x</div>
        <div class="Inventory_gainedItems__x"></div></div>`;
    modal.querySelector('[class*="Modal_closeButton"]')._onClick = () => modal.remove();
    document.body.appendChild(modal);
    return modal;
}

/** How the game treats a press outside a popup in this test */
let dismissal;

/** The game closes its popups on a press outside them, as MUI's click-away does */
function clickAway(event) {
    if (dismissal === 'never') return;
    // Only the player's own presses: the walk's are dispatched on the body and ignored, as an untrusted one may be
    if (dismissal === 'trusted only' && event.target === document.body) return;
    if (event.target.closest?.('[class*="Item_actionMenu"]')) return;
    const gone = menus();
    if (dismissal === 'fading') setTimeout(() => gone.forEach((menu) => menu.remove()), 250);
    else gone.forEach((menu) => menu.remove());
}

/** The root container react-click walks: one fiber per element that has a game handler */
function installRoot() {
    const root = document.createElement('div');
    root.id = 'root';
    Object.defineProperty(root, '_reactRootContainer', {
        get() {
            let child = null;
            for (const el of document.querySelectorAll('*')) {
                if (el._onClick || el._onContextMenu) {
                    const memoizedProps = { onClick: el._onClick, onContextMenu: el._onContextMenu };
                    child = { stateNode: el, memoizedProps, sibling: child };
                }
            }
            return { current: { child } };
        },
    });
    document.body.appendChild(root);
}

const panel = () => document.getElementById(PANEL_ID);
/** Everything a player can read: beside the button, and on hover */
const text = () =>
    [panel()?.textContent, panel() && role('open').title, note(), role('note')?.title, headerText()]
        .filter(Boolean)
        .join('\n');
const headerText = () => header?.querySelector('.toolasha-ct-loot-btn')?.textContent || '';
const note = () => role('note')?.textContent ?? '';
const role = (name) =>
    name === 'note'
        ? document.querySelector('.toolasha-ct-section-header [data-role="walk-note"]')
        : panel().querySelector(`[data-role="${name}"]`);
const label = () => role('open').textContent;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const fire = (event, payload) => {
    for (const fn of [...(state.wsHandlers.get(event) || [])]) fn(payload, null);
};
const emit = (event, payload) => {
    for (const fn of [...(state.dmHandlers.get(event) || [])]) fn(payload);
};
const opened = (hrid, count, gainedItems = [{ itemHrid: '/items/coin', count: 1000 }]) =>
    fire('loot_opened', { openedItem: { itemHrid: hrid, count }, gainedItems });
/** A player's press: the whole sequence, which the game's outside-press listener sees unless it is stopped */
function tap(el, detail = 1) {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
    }
}
const press = async () => {
    tap(role('open'));
    await tick(200);
};
const skip = async () => {
    tap(role('skip'));
    await tick(2500);
};

/** The custom tab's header as the panel draws it */
let header = null;
let anchorRect = null;
function drawHeader(entries, { button = true, parent = document.body } = {}) {
    header?.remove();
    const tab = { id: 't1', name: 'Loot', open: false, children: [], openLootButton: button, items: entries };
    const ui = Object.assign(Object.create(CustomTabsUI.prototype), {
        _config: { version: 1, tabs: [tab] },
        _injectedEls: [],
        _headerTotals: [],
    });
    const holder = document.createElement('div');
    ui._injectSectionHeader(holder, tab, 0, new Map(), 0);
    header = holder.firstElementChild;
    parent.appendChild(header);
    const lootButton = header.querySelector('.toolasha-ct-loot-btn');
    if (lootButton && anchorRect) lootButton.getBoundingClientRect = () => anchorRect;
    return lootButton;
}
const start = async (entries = [SMALL, BIG]) => {
    tap(drawHeader(entries));
    await tick(2000);
};

beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    header = null;
    anchorRect = null;
    dismissal = 'obeys';
    presses = [];
    domClicks = 0;
    handlerThrows = false;
    menuName = (hrid) => state.details[hrid]?.name;
    openLabel = (hrid, count) => (hrid === CHIM ? `Open ${count} (Keys: 99992)` : `Open ${count}`);
    Object.assign(state, {
        charId: 'c1',
        details: DETAILS,
        drops: {},
        locked: new Set(),
        favorite: new Set(),
        dmHandlers: new Map(),
        wsHandlers: new Map(),
        prices: {},
        ironCow: false,
        calculator: {
            isInitialized: true,
            MARKET_TAX: 0.04,
            resolveDropValue: (hrid) => (hrid === '/items/coin' ? { value: 1, needsTax: false } : null),
            calculateContainerValue: () => ({ expectedValue: 1000, missingCount: 0, estimatedCount: 0 }),
        },
    });
    state.otherWalk.active = false;
    state.closedOpenings = 0;
    hold({ [SMALL]: 21, [BIG]: 3, [CHIM]: 30, [KEY]: 10, [SEAL]: 4, [BAG]: 2, [CHEESE]: 9 });
    installRoot();
    buildInventory([SMALL, BIG, CHIM]);
    document.addEventListener('mousedown', clickAway);
});

afterEach(() => {
    walk.reset();
    document.removeEventListener('mousedown', clickAway);
    vi.useRealTimers();
});

describe('the order of the walk', () => {
    const worth = (map) => {
        state.calculator.calculateContainerValue = (hrid) => ({
            expectedValue: map[hrid] ?? null,
            missingCount: 0,
            estimatedCount: 0,
        });
    };
    const order = () => walk.steps.map((step) => step.hrid);

    test('the stack worth most goes first: contents times how many can be opened, not the price of one', async () => {
        // 21 × 10 = 210, 3 × 100 = 300, and 30 chests but keys for 10: 10 × 25 = 250, not 750
        worth({ [SMALL]: 10, [BIG]: 100, [CHIM]: 25 });
        await start([SMALL, CHIM, BIG]);
        expect(order()).toEqual([BIG, CHIM, SMALL]);
        expect(label()).toContain('Open 3');
    });

    test('a chest with no value goes last, and equals keep the order of the tab', async () => {
        hold({ [SMALL]: 2, [BIG]: 2, [CHIM]: 2, [KEY]: 2 });
        worth({ [CHIM]: 5, [BIG]: 5 });
        await start([SMALL, CHIM, BIG]);
        expect(order()).toEqual([CHIM, BIG, SMALL]);
    });

    test('a value sort on the tab is kept, also when values arrive later', async () => {
        worth({ [SMALL]: 1, [BIG]: 10, [CHIM]: 100 });
        walk.start({ entries: [SMALL, BIG, CHIM], sorted: true });
        expect(order()).toEqual([SMALL, BIG, CHIM]);
        walk.reset();
        state.calculator.isInitialized = false;
        state.calculator.initialize = async () => {
            state.calculator.isInitialized = true;
        };
        walk.start({ entries: [SMALL, BIG, CHIM], sorted: true });
        await tick(100);
        expect(order()).toEqual([SMALL, BIG, CHIM]);
    });

    /** Live drop tables, 2026-12-24: rates are fractions */
    const DROPS = {
        [GIFT]: [
            { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
            { itemHrid: SMALL, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: BIG, dropRate: 0.1, minCount: 1, maxCount: 1 },
            { itemHrid: GIFT, dropRate: 0.02, minCount: 1, maxCount: 1 },
        ],
        [CHIM]: [{ itemHrid: BIG, dropRate: 0.3, minCount: 1, maxCount: 5 }],
    };

    test.each([
        ['in a value sort', true, [BIG, SMALL, CHIM, GIFT], [GIFT, CHIM, BIG, SMALL]],
        ['by worth', false, [SMALL, BIG, CHIM, GIFT], [GIFT, CHIM, BIG, SMALL]],
    ])('chests that hold other chests go first, %s', (_name, sorted, entries, expected) => {
        state.drops = DROPS;
        hold({ [SMALL]: 2, [BIG]: 2, [CHIM]: 2, [KEY]: 2, [GIFT]: 2 });
        worth({ [SMALL]: 10, [BIG]: 100, [CHIM]: 1, [GIFT]: 1 });
        walk.start({ entries, sorted });
        expect(order()).toEqual(expected);
    });

    test.each([
        ['a kind of the tab', {}, [GIFT, BIG, SMALL]],
        ['a kind another tab shows', { holds: (hrid) => hrid !== SMALL }, [GIFT, BIG]],
        ['a locked kind', { locked: [SMALL] }, [GIFT, BIG]],
    ])('a chest found in a gift gets a step: %s', async (_name, { holds, locked = [] }, expected) => {
        state.drops = DROPS;
        state.locked = new Set(locked);
        hold({ [GIFT]: 2, [BIG]: 1 });
        buildInventory([GIFT]);
        // By the tab's real button, unless the case says what the tab shows
        const entries = [GIFT, BIG, SMALL];
        const button = drawHeader(entries);
        if (holds) walk.start({ tabId: 't1', anchor: button, entries, holds });
        else tap(button);
        await tick(2000);
        expect(order()).toEqual([GIFT, BIG]);
        await press();
        opened(GIFT, 2, [
            { itemHrid: SMALL, count: 2 },
            { itemHrid: BIG, count: 1 },
        ]);
        expect(order()).toEqual(expected);
    });

    test('a found chest the tab shows only once the bag has it gets its step then, and a last gift does not end the walk', async () => {
        state.drops = DROPS;
        hold({ [GIFT]: 2 });
        buildInventory([GIFT]);
        walk.start({
            tabId: 't1',
            anchor: drawHeader([GIFT]),
            entries: [GIFT],
            holds: (hrid) => state.inventory.some((item) => item.itemHrid === hrid),
        });
        await tick(2000);
        await press();
        opened(GIFT, 2, [{ itemHrid: SMALL, count: 2 }]);
        expect(order()).toEqual([GIFT]);
        hold({ [SMALL]: 2 });
        emit('items_updated');
        expect(order()).toEqual([GIFT, SMALL]);
        expect(walk.finished).toBe(false);
        await press();
        expect(walk.currentStep()).toMatchObject({ hrid: SMALL, count: 2 });
    });

    test('values that arrive after the walk began order the stacks after the one already up', async () => {
        worth({ [SMALL]: 1, [BIG]: 10, [CHIM]: 100 });
        state.calculator.isInitialized = false;
        state.calculator.initialize = async () => {
            state.calculator.isInitialized = true;
        };
        await start([SMALL, BIG, CHIM]);
        expect(order()).toEqual([SMALL, CHIM, BIG]);
        expect(walk.currentStep().hrid).toBe(SMALL);
    });
});

describe('the figures of the last opening', () => {
    test('go when the walk moves on, when it is done and when it is stopped', async () => {
        await start([SMALL, BIG]);
        const before = state.closedOpenings;
        await press();
        opened(SMALL, 21);
        expect(state.closedOpenings).toBe(before);
        await press();
        expect(state.closedOpenings).toBeGreaterThan(before);
        await press();
        opened(BIG, 3);
        const last = state.closedOpenings;
        tap(role('stop'));
        expect(state.closedOpenings).toBeGreaterThan(last);
    });
});

describe('what can be opened', () => {
    test('only loot: a scroll, the cowbell bag, a Favorite, a locked chest and food are not opened', () => {
        state.favorite.add(BIG);
        state.locked.add(CHIM);
        const { items, skipped } = classifyLootEntries([SMALL, BIG, CHIM, SEAL, BAG, CHEESE, '__linebreak__']);
        expect(items.map((item) => item.hrid)).toEqual([SMALL]);
        expect(Object.fromEntries(skipped.map((item) => [item.hrid, item.reason]))).toEqual({
            [BIG]: 'marked Favorite',
            [CHIM]: 'marked Lock',
            [SEAL]: 'a scroll: opening it starts a buff',
            [BAG]: 'left closed: a bag can be sold, opened Cowbells cannot',
        });
        expect(hasOpenableEntry([SEAL, BAG, CHEESE])).toBe(false);
    });

    test('no keys: listed as skipped with the key that is missing', () => {
        hold({ [CHIM]: 30, [SMALL]: 1 });
        const { items, skipped } = classifyLootEntries([CHIM, SMALL]);
        expect(items.map((item) => item.hrid)).toEqual([SMALL]);
        expect(skipped).toEqual([
            { hrid: CHIM, name: 'Chimerical Chest', reason: 'no Chimerical Chest Key', keyMissing: true },
        ]);
    });

    test('a tab with only refused stacks has no button, and a start says why', () => {
        expect(drawHeader([SEAL, BAG])).toBeNull();
        expect(walk.start({ entries: [SEAL, BAG] })).toEqual({
            started: false,
            message: 'Nothing here can be opened.',
        });
    });
});

describe('two presses per stack', () => {
    test('the header button brings up the popup with the amount set and sends nothing', async () => {
        await start();
        expect(menus()).toHaveLength(1);
        expect(label()).toBe('Open 21 · 1/2');
        expect(role('open').title).toContain('Small Treasure Chest ×21');
        expect(note()).toBe('');
        expect(role('skip').hidden).toBe(false);
        expect(presses).toEqual([]);
    });

    test('one press is one press of the game button, keeps the popup, and waits for the server', async () => {
        await start();
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 21 }]);
        expect(menus()).toHaveLength(1);
        expect(domClicks).toBe(0);
        expect(label()).toBe('Open 21 · 1/2');
        tap(role('open'));
        tap(role('open'));
        await tick(200);
        expect(presses).toHaveLength(1);
    });

    test('a double click sends once, and a double click on Next opens nothing', async () => {
        await start();
        tap(role('open'), 1);
        tap(role('open'), 2);
        await tick(200);
        expect(presses).toHaveLength(1);
        opened(SMALL, 21);
        tap(role('open'), 1);
        tap(role('open'), 2);
        await tick(2000);
        expect(label()).toBe('Open 3 · 2/2');
        expect(presses).toHaveLength(1);
    });

    test("the walk's own events keep clear of the game press", async () => {
        const at = [];
        await start();
        walk.syntheticAt = Date.now();
        tap(role('open'));
        await tick(100);
        at.push(presses.length);
        await tick(100);
        at.push(presses.length);
        expect(at).toEqual([0, 1]);
    });

    test('a handler that throws after sending is not followed by a second press', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        handlerThrows = true;
        await start();
        await press();
        expect(presses).toHaveLength(1);
        expect(domClicks).toBe(0);
    });

    test('the loot window leaves the button up; Next closes it, Done closes the last one and sums up', async () => {
        await start();
        await press();
        const modal = buildLootModal();
        opened(SMALL, 21);
        await tick(60_000);
        expect(label()).toBe('Next · 2/2');
        expect(panel().isConnected).toBe(true);
        expect(Number(panel().style.zIndex)).toBeGreaterThan(PANEL_Z_CAP + 2);
        expect(role('open').title).toContain('Opened 21 Small Treasure Chest · 1.0K after tax');
        expect(role('open').title).toContain('Next: Large Treasure Chest');
        expect(role('skip').hidden).toBe(true);
        expect(presses).toHaveLength(1);

        await press();
        await tick(2000);
        expect(modal.isConnected).toBe(false);
        expect(menus()).toHaveLength(1);
        expect(label()).toBe('Open 3 · 2/2');

        await press();
        const last = buildLootModal();
        opened(BIG, 3, [{ itemHrid: '/items/mystery', count: 1 }]);
        expect(label()).toBe('Done · 2/2');
        await press();
        expect(last.isConnected).toBe(false);
        expect(menus()).toHaveLength(0);
        expect(walk.active).toBe(false);
        expect(note()).toBe('Opened 24 · ≥ 1.0K');
        expect(panel()).toBeNull();
        // Other presses leave it; it goes by itself
        tap(document.body);
        expect(note()).not.toBe('');
        await tick(SUMMARY_MS);
        expect(note()).toBe('');
    });

    test('after the last stack it ends by itself, once the loot window is closed', async () => {
        await start([SMALL]);
        await press();
        const modal = buildLootModal();
        opened(SMALL, 21);
        await tick(30_000);
        expect(label()).toBe('Done · 1/1');
        expect(walk.finished).toBe(true);
        expect(panel().dataset.active).toBe('false');
        modal.remove();
        await tick(500);
        expect(walk.active).toBe(false);
        expect(panel()).toBeNull();
        expect(note()).toBe('Opened 21 · 1.0K');
    });

    test("the game's own Open button counts, even when the stack empties before its answer", async () => {
        await start();
        hold({ [BIG]: 3 });
        emit('items_updated');
        opened(SMALL, 21);
        await tick(5000);
        expect(role('open').title).toContain('Opened 21 Small Treasure Chest');
        expect(text()).not.toContain('Skipped Small');
        expect(presses).toEqual([]);
    });

    test('a stack that leaves by itself is said beside the button and waits for Next', async () => {
        await start();
        hold({ [BIG]: 3 });
        emit('items_updated');
        await tick(2000);
        expect(note()).toBe('Small Treasure Chest: not in the inventory');
        expect(label()).toBe('Next · 2/2');
    });

    test('an ignored press is reported after the wait and can be retried', async () => {
        await start();
        await press();
        await tick(4000);
        expect(note()).toBe('no answer, press again');
        expect(role('open').title).toContain("The game didn't answer.");
        expect(role('open').disabled).toBe(false);
        await press();
        expect(presses).toHaveLength(2);
    });

    test("another item's loot_opened does not answer the press", async () => {
        await start();
        await press();
        opened(BIG, 3);
        expect(label()).toBe('Open 21 · 1/2');
        expect(role('open').disabled).toBe(true);
        // Dimmed but solid, or the header's button behind it shows through
        expect(role('open').style.opacity).toBe('');
        expect(role('open').style.filter).toBe('brightness(0.6)');
    });

    test('a popup closed or showing another item is brought back, and that press opens nothing', async () => {
        await start();
        closeMenus();
        buildMenu(BIG);
        await press();
        expect(presses).toEqual([]);
        expect(note()).toBe('popup was closed, press again');
        await tick(2000);
        expect(menus()).toHaveLength(1);
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 21 }]);
    });

    test("a translated popup of another item is not taken for this step's", async () => {
        menuName = (hrid) => (hrid === BIG ? '大宝箱' : '小宝箱');
        await start();
        expect(note()).toBe('');
        closeMenus();
        buildMenu(BIG);
        await press();
        expect(presses).toEqual([]);
        expect(note()).toBe('popup was closed, press again');
    });

    test('a stack that grew is re-read at the press: the box is fixed first, the next press opens', async () => {
        await start();
        hold({ [SMALL]: 25, [BIG]: 3 });
        await press();
        expect(presses).toEqual([]);
        expect(note()).toBe('amount set, press again');
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 25 }]);
    });

    test('fewer keys than chests: opens as many as the keys, also on a translated client', async () => {
        openLabel = (hrid, count) => `打开 ${count} (钥匙: 99992)`;
        menuName = () => '奇幻宝箱';
        await start([CHIM]);
        expect(note()).toBe('keys for 10 of 30');
        expect(role('open').title).toContain('Uses 10 Chimerical Chest Key (10 held)');
        expect(role('open').title).toContain('Only enough keys for 10 of 30');
        expect(menus()[0].querySelector('input').value).toBe('10');
        await press();
        expect(presses).toEqual([{ hrid: CHIM, count: 10 }]);
    });

    test('a chest with no key at all is named in the closing line', async () => {
        hold({ [CHIM]: 30, [SMALL]: 1 });
        await start([CHIM, SMALL]);
        await press();
        opened(SMALL, 1);
        await press();
        expect(note()).toBe('Opened 1 · 1.0K · no Chimerical Chest Key');
    });

    test('a count of 1 is not confused with the "1" quick button, and grouped digits are read', async () => {
        hold({ [SMALL]: 1, [BIG]: 4227 });
        // No values: the order of the tab
        state.calculator.calculateContainerValue = () => ({ expectedValue: null });
        openLabel = (hrid, count) => `Open ${count.toLocaleString('en-US')}`;
        await start();
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 1 }]);
        opened(SMALL, 1);
        await press();
        await tick(2000);
        await press();
        expect(presses[1]).toEqual({ hrid: BIG, count: 4227 });
    });

    test('a button it cannot tell apart is left to the player', async () => {
        openLabel = () => 'Open';
        await start();
        await press();
        expect(presses).toEqual([]);
        expect(note()).toBe("press the game's Open");
    });

    test('a button the game shows disabled is not pressed', async () => {
        await start();
        menus()[0].querySelector('.open').classList.add('Mui-disabled');
        await press();
        expect(presses).toEqual([]);
        expect(note()).toBe('Open is disabled');
    });

    test('Skip brings up the next stack, sends nothing, and says the skip once', async () => {
        await start();
        await skip();
        expect(presses).toEqual([]);
        expect(label()).toBe('Open 3 · 2/2');
        expect(role('open').title.split('\n')).toContain('Skipped Small Treasure Chest');
        expect(role('open').title).not.toContain(': skipped');
    });
});

describe('leftover popups', () => {
    const FIVE = ['one', 'two', 'three', 'four', 'five'].map((n) => `/items/${n}_chest`);
    const six = [...FIVE, SMALL];
    beforeEach(() => {
        state.details = { ...DETAILS, ...Object.fromEntries(FIVE.map((hrid) => [hrid, loot(hrid)])) };
        hold(Object.fromEntries(six.map((hrid) => [hrid, 2])));
        document.querySelector('[class*="Inventory_items"]').remove();
        buildInventory(six);
    });

    test.each(['obeys', 'trusted only', 'fading'])(
        'five stacks skipped in a row leave one popup (the game %s)',
        async (mode) => {
            dismissal = mode;
            await start(six);
            for (let i = 0; i < 5; i++) await skip();
            expect(label()).toBe('Open 2 · 6/6');
            expect(menus()).toHaveLength(1);
            await press();
            expect(presses).toEqual([{ hrid: SMALL, count: 2 }]);
        }
    );

    test('a popup the player did not press away is pressed outside by the walk, and checked', async () => {
        await start(six);
        expect(menus()).toHaveLength(1);
        // Without a press on the page, so nothing but the walk's own press outside can close the first popup
        walk.skip();
        await tick(2500);
        expect(menus()).toHaveLength(1);
        expect(menus()[0].textContent).toContain(FIVE[1]);
    });

    test('a popup that will not close is said, and only the right one is ever pressed', async () => {
        dismissal = 'never';
        await start(six);
        await skip();
        expect(menus().length).toBeGreaterThan(1);
        expect(note()).toBe('close the other popup');
        await press();
        expect(presses).toEqual([{ hrid: FIVE[1], count: 2 }]);
        tap(role('stop'));
        await tick(2000);
        expect(note()).toContain('close the item popup');
    });

    test('stop and the end close the last popup', async () => {
        await start(six);
        tap(role('stop'));
        await tick(1000);
        expect(menus()).toHaveLength(0);
    });
});

describe('where the button is', () => {
    const rect = (left, top) => ({ left, top, width: 60, height: 18, right: left + 60, bottom: top + 18 });
    const box = () => ({
        left: parseFloat(panel().style.left),
        top: parseFloat(panel().style.top),
        width: parseFloat(role('open').style.width),
    });

    afterEach(() => {
        window.innerWidth = 1024;
    });

    test('over the pressed spot at one width, through every state', async () => {
        anchorRect = rect(200, 300);
        await start();
        const first = box();
        expect(first).toEqual({ left: 200, top: 300, width: 150 });
        await press();
        expect(box()).toEqual(first);
        opened(SMALL, 21);
        expect(box()).toEqual(first);
    });

    test('at the right edge of a 412 px phone it stays inside the window and under the pressed spot', async () => {
        window.innerWidth = 412;
        anchorRect = rect(345, 300);
        await start();
        const at = box();
        expect(at.left + at.width).toBeLessThanOrEqual(412 - 4);
        expect(at.left).toBeLessThanOrEqual(345);
        expect(at.left + at.width).toBeGreaterThanOrEqual(345 + 60);
        // No room beside it: the box is one button wide, so Skip and x wrap under
        expect(parseFloat(panel().style.maxWidth)).toBe(150);
    });

    test('the text size setting does not widen the button past its spot', async () => {
        const style = document.createElement('style');
        style.textContent = '[data-toolasha-surface] > * { zoom: 1.5; }';
        document.head.appendChild(style);
        anchorRect = rect(200, 300);
        await start();
        expect(parseFloat(role('open').style.width)).toBe(100);
        expect(parseFloat(role('open').style.height)).toBe(12);
        style.remove();
    });

    describe('when the list scrolls', () => {
        const scrollTo = (list, top) => {
            header.querySelector('.toolasha-ct-loot-btn').getBoundingClientRect = () => rect(200, top);
            list.dispatchEvent(new Event('scroll'));
        };
        const startInList = async () => {
            const list = document.createElement('div');
            list.getBoundingClientRect = () => ({
                left: 0,
                top: 100,
                right: 800,
                bottom: 600,
                width: 800,
                height: 500,
            });
            document.body.appendChild(list);
            anchorRect = rect(200, 300);
            tap(drawHeader([SMALL, BIG], { parent: list }));
            await tick(2000);
            return list;
        };

        test('the controls move with their tab, and stay there through a press', async () => {
            const list = await startInList();
            scrollTo(list, 220);
            expect(box()).toEqual({ left: 200, top: 220, width: 150 });
            await press();
            opened(SMALL, 21);
            expect(box()).toEqual({ left: 200, top: 220, width: 150 });
        });

        test('they are out of sight while the header is, and come back with it', async () => {
            const list = await startInList();
            for (const hiddenAt of [60, 595]) {
                scrollTo(list, hiddenAt);
                expect(panel().style.visibility).toBe('hidden');
            }
            expect(walk.active).toBe(true);
            scrollTo(list, 150);
            expect(panel().style.visibility).toBe('');
            expect(box().top).toBe(150);
        });

        test('with the header out of view they come beside an open loot window, and are gone again with it', async () => {
            const list = await startInList();
            const modal = buildLootModal();
            modal.firstElementChild.className = 'Modal_modal__x';
            modal.firstElementChild.getBoundingClientRect = () => rect(400, 300);
            scrollTo(list, 60);
            expect(panel().style.visibility).toBe('');
            expect(box().top).toBe(318 + 6);
            modal.remove();
            await tick(300);
            expect(panel().style.visibility).toBe('hidden');
        });

        test('another list scrolling moves nothing', async () => {
            await startInList();
            const chat = document.createElement('div');
            document.body.appendChild(chat);
            scrollTo(chat, 150);
            expect(box().top).toBe(300);
        });

        test('nothing listens once the walk is over, and its closing words sit in the header', async () => {
            const list = await startInList();
            await press();
            opened(SMALL, 21);
            tap(role('stop'));
            scrollTo(list, 150);
            expect(panel()).toBeNull();
            expect(role('note').parentElement).toBe(header);
        });
    });

    describe("when the game's loot window lies where the controls are", () => {
        const frame = (left, top, width, height) => {
            const modal = buildLootModal();
            // Told by its classes: the title is in the player's language
            modal.firstElementChild.className = 'Modal_modal__x';
            modal.firstElementChild.prepend('開啟的戰利品');
            modal.firstElementChild.getBoundingClientRect = () => ({
                left,
                top,
                width,
                height,
                right: left + width,
                bottom: top + height,
            });
            return modal;
        };
        /** Open the first stack; the window comes after the message that brings its loot */
        const openOne = async (...at) => {
            await press();
            opened(SMALL, 21);
            const modal = frame(...at);
            await tick(300);
            return modal;
        };
        const phone = async (left = 60) => {
            window.innerWidth = 412;
            window.innerHeight = 915;
            anchorRect = rect(left, 440);
            await start();
        };
        afterEach(() => {
            window.innerHeight = 768;
        });

        test('they stand below it, and are back on the header once it is closed', async () => {
            await phone();
            const modal = await openOne(100, 360, 212, 200);
            expect(box()).toEqual({ left: 60, top: 566, width: 150 });
            expect(label()).toContain('Next');
            modal.remove();
            await tick(300);
            expect(box()).toEqual({ left: 60, top: 440, width: 150 });
        });

        test('Next closes it and goes on from the header', async () => {
            await phone();
            await openOne(100, 360, 212, 200);
            await press();
            await tick(300);
            expect(document.querySelector('[class*="Modal_modalContainer"]')).toBeNull();
            expect(box().top).toBe(440);
            expect(label()).toContain('Open 3');
        });

        test('they stand above it with no room below, and stay put when it fills the screen', async () => {
            await phone();
            const modal = await openOne(100, 300, 212, 600);
            expect(box().top).toBe(300 - 6 - 18);
            modal.remove();
            frame(0, 0, 412, 915);
            await tick(300);
            expect(box().top).toBe(440);
            expect(panel().style.visibility).toBe('');
        });

        test('at the edge of a phone they come in far enough to be on one line', async () => {
            await phone(345);
            await openOne(100, 360, 212, 200);
            expect(box().left + 220).toBeLessThanOrEqual(412 - 4);
            expect(parseFloat(panel().style.maxWidth)).toBeGreaterThanOrEqual(220);
        });

        test('one beside them moves nothing', async () => {
            await phone();
            await openOne(300, 360, 100, 200);
            expect(box().top).toBe(440);
        });
    });

    test('a header redraw mid-walk keeps the button, also once its stacks are opened', async () => {
        await start([SMALL]);
        await press();
        hold({});
        opened(SMALL, 21);
        expect(drawHeader([SMALL])).not.toBeNull();
        await tick(1500);
        expect(walk.active).toBe(true);
        expect(label()).toBe('Done · 1/1');
    });

    test('a header redrawn without the button, or gone, ends the walk and removes the controls', async () => {
        await start();
        drawHeader([SMALL, BIG], { button: false });
        await tick(3000);
        expect(walk.active).toBe(false);
        expect(panel()).toBeNull();
        expect(menus()).toHaveLength(0);
    });

    test('a header put off while the inventory is hidden does not end the walk', async () => {
        await start();
        const hidden = document.createElement('div');
        hidden.className = 'TabPanel_hidden__x';
        document.body.appendChild(hidden);
        hidden.appendChild(document.querySelector('[class*="Inventory_items"]'));
        header.remove();
        await tick(5000);
        expect(walk.active).toBe(true);
        expect(panel()).not.toBeNull();
    });
});

describe('ending', () => {
    test('stop mid-wait says the last open is unconfirmed, and a late answer changes nothing', async () => {
        await start();
        await press();
        tap(role('stop'));
        expect(note()).toBe('Opened 0 · last open unconfirmed');
        opened(SMALL, 21);
        await tick(5000);
        expect(note()).toBe('Opened 0 · last open unconfirmed');
    });

    test('the next press clears the summary, also one that starts no walk', async () => {
        await start();
        await press();
        opened(SMALL, 21);
        tap(role('stop'));
        expect(note()).toContain('Opened 21');
        state.otherWalk.active = true;
        await start();
        expect(note()).toBe('');
        expect(panel()).toBeNull();
    });

    test('stop with nothing opened and nothing to say just removes the controls', async () => {
        await start();
        tap(role('stop'));
        expect(panel()).toBeNull();
    });

    test('a character switch mid-walk ends it, and nothing is pressed or counted after', async () => {
        await start();
        tap(role('open'));
        state.charId = 'c2';
        emit('character_switching');
        await tick(200);
        expect(presses).toEqual([]);
        expect(panel()).toBeNull();
        expect(state.wsHandlers.get('loot_opened').size).toBe(0);
    });

    test('a switch seen only at the press ends it too', async () => {
        await start();
        state.charId = 'c2';
        await press();
        expect(presses).toEqual([]);
        expect(walk.active).toBe(false);
    });

    test('one walk at a time, and not over the alchemy walk', async () => {
        state.otherWalk.active = true;
        await start();
        expect(headerText()).toBe('Stop the alchemy walk first.');
        expect(panel()).toBeNull();
        state.otherWalk.active = false;
        await start();
        expect(walk.start({ entries: [SMALL] }).message).toBe('Loot is already being opened.');
    });
});

describe('sells for more unopened', () => {
    test('said only on a real bid and a complete expected value, after tax and keys', () => {
        state.prices = { [SMALL]: { bid: 2000, ask: 2100 } };
        expect(sellsForMore(SMALL)).toEqual({ sell: 1920, open: 1000 });
        state.prices = { [SMALL]: { bid: 2000, bidEstimated: true } };
        expect(sellsForMore(SMALL)).toBeNull();
        state.prices = { [CHIM]: { bid: 900 } };
        expect(sellsForMore(CHIM)).toBeNull();
        state.prices = { [CHIM]: { bid: 900 }, [KEY]: { ask: 500 } };
        expect(sellsForMore(CHIM)).toEqual({ sell: 864, open: 500 });
        state.calculator.calculateContainerValue = () => ({ expectedValue: 10, missingCount: 1, estimatedCount: 0 });
        expect(sellsForMore(CHIM)).toBeNull();
    });

    test('the step says so beside the button and colors Skip', async () => {
        state.prices = { [SMALL]: { bid: 2000 } };
        await start();
        expect(note()).toBe('sells for more unopened');
        expect(role('open').title).toContain('Sells for more unopened: 1.9K each after tax, opening averages 1.0K');
        expect(role('skip').style.color).not.toBe(role('open').style.color);
    });
});

describe('a single chest takes one press', () => {
    /** Every right click the game's tile handler acted on, under its own condition */
    const rights = [];
    beforeEach(() => {
        rights.length = 0;
        // No values: the order of the tab
        state.calculator.calculateContainerValue = () => ({ expectedValue: null });
        for (const tile of document.querySelectorAll('[class*="Item_item__x"]')) {
            const hrid = [SMALL, BIG, CHIM].find((h) => tile.innerHTML.includes(`#${h.split('/').pop()}"`));
            tile._onContextMenu = (event) => {
                if (event.nativeEvent?.pointerType === 'mouse' || event.button === 2) rights.push(hrid);
            };
        }
    });
    const answer = async (hrid) => {
        opened(hrid, 1);
        await tick(1000);
    };

    test('the header press opens a single first stack, with no popup', async () => {
        hold({ [SMALL]: 1, [BIG]: 3 });
        await start();
        expect(rights).toEqual([SMALL]);
        expect(menus()).toHaveLength(0);
        expect(presses).toEqual([]);
    });

    test.each([
        [
            'two singles in a row: one press each, then Done',
            { [SMALL]: 1, [BIG]: 1 },
            async () => {
                await answer(SMALL);
                expect(label()).toBe('Open 1 · 2/2');
                expect(role('open').title).toContain('Next: Large Treasure Chest');
                await press();
                expect(rights).toEqual([SMALL, BIG]);
                await answer(BIG);
                expect(label()).toBe('Done · 2/2');
            },
        ],
        [
            'two taps around a fast answer open only the first',
            { [SMALL]: 1, [BIG]: 1 },
            async () => {
                opened(SMALL, 1);
                await press();
                expect(rights).toEqual([SMALL]);
                expect(label()).toBe('Open 1 · 2/2');
            },
        ],
        [
            'Skip beside "Open 1" leaves that single out',
            { [SMALL]: 1, [BIG]: 1 },
            async () => {
                await answer(SMALL);
                await skip();
                expect(rights).toEqual([SMALL]);
                expect(walk.skipped.map((item) => item.hrid)).toEqual([BIG]);
                expect(walk.active).toBe(false);
            },
        ],
        [
            'a double click on Done does not open a skipped single from the header',
            { [SMALL]: 1, [BIG]: 1 },
            async () => {
                await answer(SMALL);
                // The last stack's Skip ends the walk; the header button is under the pointer at once
                tap(role('skip'));
                expect(walk.active).toBe(false);
                tap(drawHeader([SMALL, BIG]));
                await tick(1000);
                expect(rights).toEqual([SMALL]);
                expect(label()).toBe('Open 1 · 1/2');
            },
        ],
        [
            'no answer: said, and the next press tries again',
            { [SMALL]: 1, [BIG]: 3 },
            async () => {
                await tick(4000);
                expect(note()).toBe('no answer, press again');
                await press();
                expect(rights).toEqual([SMALL, SMALL]);
            },
        ],
        [
            'a single that grew to 3 before the press gets the popup step',
            { [SMALL]: 3, [BIG]: 1 },
            async () => {
                await press();
                opened(SMALL, 3);
                await tick(1000);
                hold({ [BIG]: 3 });
                await press();
                await tick(2000);
                expect(rights).toEqual([]);
                expect(label()).toBe('Open 3 · 2/2');
                expect(menus()).toHaveLength(1);
            },
        ],
        [
            'a single that left before the press is dropped',
            { [SMALL]: 1, [BIG]: 1 },
            async () => {
                await answer(SMALL);
                hold({});
                await press();
                expect(rights).toEqual([SMALL]);
                expect(walk.skipped.map((item) => item.reason)).toEqual(['not in the inventory']);
            },
        ],
    ])('%s', async (_name, held, run) => {
        hold(held);
        await start();
        await run();
    });

    test.each([
        ['it sells for more unopened', () => (state.prices = { [SMALL]: { bid: 2000 } })],
        ['the calculator has not started', () => (state.calculator.isInitialized = false)],
        ['its tile has no handler', () => delete document.querySelector('[class*="Item_item__x"]')._onContextMenu],
    ])('two presses when %s', async (_name, arrange) => {
        state.calculator.calculateContainerValue = () => ({ expectedValue: 1000, missingCount: 0, estimatedCount: 0 });
        arrange();
        hold({ [SMALL]: 1 });
        await start([SMALL]);
        expect(rights).toEqual([]);
        expect(menus()).toHaveLength(1);
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 1 }]);
    });
});

describe('a walk told what its tab still holds', () => {
    test('a stack that left the tab after its popup came up is not opened', async () => {
        let held = true;
        drawHeader([SMALL]);
        walk.start({ tabId: 't1', entries: [SMALL], allows: () => held });
        await tick(2000);
        held = false;
        await press();
        expect(presses).toEqual([]);
    });
});
