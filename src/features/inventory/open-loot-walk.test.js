/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 'c1',
    inventory: [],
    details: {},
    locked: new Set(),
    favorite: new Set(),
    dmHandlers: new Map(),
    wsHandlers: new Map(),
    prices: {},
    calculator: null,
    ironCow: false,
    otherWalk: { active: false },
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
        getInitClientData: () => ({ itemDetailMap: state.details }),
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
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => false, Z_FLOATING_PANEL: 1100 } }));
vi.mock('../../utils/panel-geometry.js', async (importOriginal) => ({
    ...(await importOriginal()),
    saveGeometry: async () => {},
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    restoreGeometry: async () => {},
}));
vi.mock('../../utils/key-cost.js', () => ({
    getKeyCostInfo: (hrid) => ({ unitCost: state.prices[hrid]?.ask || null, estimated: false }),
}));
vi.mock('../alchemy/transmute-queue-game.js', () => ({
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
}));
vi.mock('../alchemy/transmute-queue-walk.js', () => ({ default: state.otherWalk, ACCEPT_TIMEOUT_MS: 4000 }));
vi.mock('../crafting-plan/crafting-plan-walk.js', () => ({ default: { active: false } }));

import walk, { PANEL_ID, WALK_Z, sellsForMore } from './open-loot-walk.js';
import { classifyLootEntries, hasOpenableEntry } from '../../utils/open-loot-items.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';

const SMALL = '/items/small_treasure_chest';
const BIG = '/items/large_treasure_chest';
const CHIM = '/items/chimerical_chest';
const KEY = '/items/chimerical_chest_key';
const SEAL = '/items/seal_of_wisdom';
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
    closeMenus();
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

/** The game closes a popup on a press outside it, as MUI's click-away does */
function clickAway(event) {
    if (event.target.closest?.('[class*="Item_actionMenu"], [class*="Item_itemContainer"]')) return;
    closeMenus();
}

/** The root container react-click walks: one fiber per element that has a game handler */
function installRoot() {
    const root = document.createElement('div');
    root.id = 'root';
    Object.defineProperty(root, '_reactRootContainer', {
        get() {
            let child = null;
            for (const el of document.querySelectorAll('*')) {
                if (el._onClick) child = { stateNode: el, memoizedProps: { onClick: el._onClick }, sibling: child };
            }
            return { current: { child } };
        },
    });
    document.body.appendChild(root);
}

const panel = () => document.getElementById(PANEL_ID);
const text = () => panel()?.textContent || '';
const role = (name) => panel().querySelector(`[data-role="${name}"]`);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const fire = (event, payload) => {
    for (const fn of [...(state.wsHandlers.get(event) || [])]) fn(payload, null);
};
const emit = (event, payload) => {
    for (const fn of [...(state.dmHandlers.get(event) || [])]) fn(payload);
};
const opened = (hrid, count, gainedItems = [{ itemHrid: '/items/coin', count: 1000 }]) =>
    fire('loot_opened', { openedItem: { itemHrid: hrid, count }, gainedItems });
/** A real press on the walk's main button, then the next task */
const press = async () => {
    role('open').click();
    await tick(1);
};
const start = async (entries = [SMALL, BIG]) => {
    const result = walk.start({ tabName: 'Loot', entries });
    await tick(1100);
    return result;
};

beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    presses = [];
    domClicks = 0;
    handlerThrows = false;
    menuName = (hrid) => DETAILS[hrid]?.name;
    openLabel = (hrid, count) => (hrid === CHIM ? `Open ${count} (Keys: 99992)` : `Open ${count}`);
    Object.assign(state, {
        charId: 'c1',
        details: DETAILS,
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
    hold({ [SMALL]: 21, [BIG]: 3, [CHIM]: 30, [KEY]: 10, [SEAL]: 4, [BAG]: 2, [CHEESE]: 9 });
    installRoot();
    buildInventory([SMALL, BIG, CHIM]);
    document.addEventListener('click', clickAway);
});

afterEach(() => {
    walk.reset();
    document.removeEventListener('click', clickAway);
    vi.useRealTimers();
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
        expect(skipped).toEqual([{ hrid: CHIM, name: 'Chimerical Chest', reason: 'no Chimerical Chest Key' }]);
    });

    test('a tab with only refused stacks starts no walk and says so', async () => {
        const result = await start([SEAL, BAG]);
        expect(result.started).toBe(false);
        expect(text()).toContain('Nothing in Loot can be opened now.');
        expect(menus()).toHaveLength(0);
    });
});

describe('two presses per stack', () => {
    test('starting brings up the popup with the amount set and sends nothing', async () => {
        await start();
        expect(menus()).toHaveLength(1);
        expect(role('open').textContent).toBe('Open 21');
        expect(text()).toContain('Stack 1 of 2: Small Treasure Chest ×21');
        expect(presses).toEqual([]);
    });

    test('one press is one press of the game button, survives click-away, and waits for the server', async () => {
        await start();
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 21 }]);
        expect(domClicks).toBe(0);
        // Still on the same stack: the press alone changes no step
        expect(text()).toContain('Stack 1 of 2');
        role('open').click();
        role('open').click();
        await tick(10);
        expect(presses).toHaveLength(1);
    });

    test('a double click sends once', async () => {
        await start();
        role('open').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        role('open').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
        await tick(10);
        expect(presses).toHaveLength(1);
    });

    test('a handler that throws after sending is not followed by a second press', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        handlerThrows = true;
        await start();
        await press();
        expect(presses).toHaveLength(1);
        expect(domClicks).toBe(0);
    });

    test('the answer shows the result and waits; Next closes the loot window and brings up the next stack', async () => {
        await start();
        await press();
        const modal = buildLootModal();
        opened(SMALL, 21);
        await tick(60_000);
        expect(text()).toContain('Opened 21 Small Treasure Chest · value 1.0K after tax');
        expect(text()).toContain('Next, stack 2 of 2: Large Treasure Chest');
        expect(role('open').textContent).toBe('Next');
        expect(modal.isConnected).toBe(true);
        expect(presses).toHaveLength(1);

        closeMenus();
        await press();
        await tick(1100);
        expect(modal.isConnected).toBe(false);
        expect(menus()).toHaveLength(1);
        expect(role('open').textContent).toBe('Open 3');
        expect(presses).toHaveLength(1);

        await press();
        opened(BIG, 3, [{ itemHrid: '/items/mystery', count: 1 }]);
        expect(presses).toEqual([
            { hrid: SMALL, count: 21 },
            { hrid: BIG, count: 3 },
        ]);
        expect(text()).toContain('Opened 3 Large Treasure Chest · value unknown');
        expect(text()).toContain('Done: opened 24 from 2 stacks · value ≥ 1.0K after tax');
    });

    test('the walk sits above the loot window Treasure Tracker lifts', () => {
        expect(WALK_Z).toBeGreaterThan(PANEL_Z_CAP + 2);
    });

    test("the game's own Open button counts, even when the stack empties before its answer", async () => {
        await start();
        hold({ [BIG]: 3 });
        emit('items_updated');
        opened(SMALL, 21);
        await tick(5000);
        expect(text()).toContain('Opened 21 Small Treasure Chest');
        expect(text()).not.toContain('Skipped Small');
        expect(presses).toEqual([]);
    });

    test('a stack that leaves by itself is skipped and waits for Next', async () => {
        await start();
        hold({ [BIG]: 3 });
        emit('items_updated');
        await tick(2000);
        expect(text()).toContain('Small Treasure Chest: not in the inventory');
        expect(role('open').textContent).toBe('Next');
    });

    test('an ignored press is reported after the wait and can be retried', async () => {
        await start();
        await press();
        await tick(4000);
        expect(text()).toContain("The game didn't answer.");
        expect(text()).toContain('Stack 1 of 2');
        expect(role('open').disabled).toBe(false);
        await press();
        expect(presses).toHaveLength(2);
    });

    test("another item's loot_opened does not answer the press", async () => {
        await start();
        await press();
        opened(BIG, 3);
        expect(text()).toContain('Stack 1 of 2');
        expect(text()).not.toContain('Opened 3');
        expect(text()).toContain('Waiting for the game…');
    });

    test('a popup closed or showing another item is brought back, and that press opens nothing', async () => {
        await start();
        buildMenu(BIG);
        await press();
        expect(presses).toEqual([]);
        expect(text()).toContain('The item popup was not open.');
        await tick(1100);
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 21 }]);
    });

    test("a translated popup of another item is not taken for this step's", async () => {
        menuName = (hrid) => (hrid === BIG ? '大宝箱' : '小宝箱');
        await start();
        expect(text()).toContain('Popup ready.');
        buildMenu(BIG);
        await press();
        expect(presses).toEqual([]);
        expect(text()).toContain('The item popup was not open.');
    });

    test('a stack that grew is re-read at the press: the box is fixed first, the next press opens', async () => {
        await start();
        hold({ [SMALL]: 25, [BIG]: 3 });
        await press();
        expect(presses).toEqual([]);
        expect(text()).toContain('Amount set to 25. Press Open again.');
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 25 }]);
    });

    test('fewer keys than chests: opens as many as the keys, also on a translated client', async () => {
        openLabel = (hrid, count) => `打开 ${count} (钥匙: 99992)`;
        menuName = () => '奇幻宝箱';
        await start([CHIM]);
        expect(text()).toContain('Uses 10 Chimerical Chest Key (10 held)');
        expect(text()).toContain('Only enough keys for 10 of 30');
        expect(menus()[0].querySelector('input').value).toBe('10');
        await press();
        expect(presses).toEqual([{ hrid: CHIM, count: 10 }]);
    });

    test('a count of 1 is not confused with the "1" quick button, and grouped digits are read', async () => {
        hold({ [SMALL]: 1, [BIG]: 4227 });
        openLabel = (hrid, count) => `Open ${count.toLocaleString('en-US')}`;
        await start();
        await press();
        expect(presses).toEqual([{ hrid: SMALL, count: 1 }]);
        opened(SMALL, 1);
        await press();
        await tick(1100);
        await press();
        expect(presses[1]).toEqual({ hrid: BIG, count: 4227 });
    });

    test('a button it cannot tell apart is left to the player', async () => {
        openLabel = () => 'Open';
        await start();
        await press();
        expect(presses).toEqual([]);
        expect(text()).toContain("Can't tell the game's Open button apart here.");
    });

    test('a button the game shows disabled is not pressed', async () => {
        await start();
        menus()[0].querySelector('.open').classList.add('Mui-disabled');
        await press();
        expect(presses).toEqual([]);
        expect(text()).toContain("The game's Open button is not enabled.");
    });

    test('Skip brings up the next stack and sends nothing', async () => {
        await start();
        role('skip').click();
        await tick(1100);
        expect(presses).toEqual([]);
        expect(role('open').textContent).toBe('Open 3');
        expect(text()).toContain('Skipped Small Treasure Chest: skipped');
    });
});

describe('ending', () => {
    test('a character switch mid-walk ends it, and nothing is pressed or counted after', async () => {
        await start();
        role('open').click();
        state.charId = 'c2';
        emit('character_switching');
        await tick(10);
        expect(presses).toEqual([]);
        expect(text()).toContain('Character switched. The walk ended.');
        expect(state.wsHandlers.get('loot_opened').size).toBe(0);
        expect(role('open').hidden).toBe(true);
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
        expect((await start()).message).toBe('Stop the alchemy walk first.');
        state.otherWalk.active = false;
        await start();
        expect(walk.start({ entries: [SMALL] }).message).toBe('Loot is already being opened.');
        role('stop').click();
        expect(text()).toContain('Stopped: opened 0 from 0 stacks');
        role('stop').click();
        expect(panel()).toBeNull();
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

    test('the step says so in one line and highlights Skip', async () => {
        state.prices = { [SMALL]: { bid: 2000 } };
        await start();
        expect(text()).toContain('Sells for more unopened: 1.9K each after tax, opening averages 1.0K');
        expect(role('skip').dataset.variant).toBe('primary');
        expect(role('open').dataset.variant).toBe('quiet');
    });
});
