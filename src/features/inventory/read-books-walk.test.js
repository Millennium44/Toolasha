/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 7,
    inventory: [],
    details: {},
    abilities: [],
    skills: [],
    actions: [],
    locked: new Set(),
    favorite: new Set(),
    dmHandlers: new Map(),
    wsHandlers: new Map(),
    prices: {},
    otherWalk: { active: false },
    craftingWalk: { active: false },
    walk: null,
    lootWalk: null,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, fn) => {
            const set = state.dmHandlers.get(event) || new Set();
            set.add(fn);
            state.dmHandlers.set(event, set);
        },
        off: (event, fn) => state.dmHandlers.get(event)?.delete(fn),
        get characterData() {
            return { characterAbilities: state.abilities };
        },
        getCurrentCharacterId: () => state.charId,
        getCurrentActions: () => state.actions,
        getSkills: () => state.skills,
        getInventory: () => state.inventory,
        getItemDetails: (hrid) => state.details[hrid] || null,
        getInitClientData: () => ({
            itemDetailMap: state.details,
            skillDetailMap: { '/skills/magic': { name: 'Magic' } },
        }),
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
vi.mock('../../api/marketplace.js', () => ({
    default: { priceVersion: 0, on: () => {}, off: () => {}, getPrice: (hrid) => state.prices[hrid] || null },
}));
vi.mock('../../core/storage.js', () => ({ default: { get: async () => null, set: async () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback = null) => fallback, Z_FLOATING_PANEL: 1100 },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('./inventory-sort.js', () => ({ default: {} }));
vi.mock('./inventory-badge-manager.js', () => ({ default: {} }));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../alchemy/transmute-queue-game.js', () => ({
    canRemoveCatalyst: () => false,
    removeCatalyst: () => false,
    isDisabledButton: (button) => button.disabled || button.className.includes('Mui-disabled'),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    openLootWalk: () => state.lootWalk,
    readBooksWalk: () => state.walk,
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));
vi.mock('../alchemy/transmute-queue-walk.js', () => ({ default: state.otherWalk, ACCEPT_TIMEOUT_MS: 4000 }));
vi.mock('../crafting-plan/crafting-plan-walk.js', () => ({ default: state.craftingWalk }));

import walk from './read-books-walk.js';
import lootWalk from './open-loot-walk.js';
import { PANEL_ID } from './tab-walk.js';
import { classifyBookEntries } from '../../utils/read-book-items.js';
import CustomTabsUI from './custom-tabs/custom-tabs-ui.js';
import * as data from './custom-tabs/custom-tabs-data.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';

state.walk = walk;
state.lootWalk = lootWalk;

const INVINCIBLE = '/items/invincible';
const FIREBALL = '/items/fireball';
const HEAL = '/items/heal';
const LOCKED = '/items/meteor';
const CHEST = '/items/small_treasure_chest';

const book = (name, abilityHrid, level = 1) => ({
    name,
    categoryHrid: '/item_categories/ability_book',
    abilityBookDetail: { abilityHrid, levelRequirements: [{ skillHrid: '/skills/magic', level }], experienceGain: 500 },
});
const DETAILS = {
    [INVINCIBLE]: book('Invincible', '/abilities/invincible'),
    [FIREBALL]: book('Fireball', '/abilities/fireball'),
    [HEAL]: book('Heal', '/abilities/heal'),
    [LOCKED]: book('Meteor', '/abilities/meteor', 90),
    [CHEST]: { name: 'Small Treasure Chest', isOpenable: true, categoryHrid: '/item_categories/loot' },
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
const held = (hrid) => state.inventory.find((item) => item.itemHrid === hrid)?.count || 0;
const icon = (hrid) => `<svg><use href="/items_sprite.svg#${hrid.split('/').pop()}"></use></svg>`;

const fire = (event, payload) => {
    for (const fn of [...(state.wsHandlers.get(event) || [])]) fn(payload, null);
};
const emit = (event, payload) => {
    for (const fn of [...(state.dmHandlers.get(event) || [])]) fn(payload);
};
const setCount = (hrid, count) => {
    hold(Object.fromEntries(state.inventory.map((item) => [item.itemHrid, item.count]).concat([[hrid, count]])));
    state.inventory = state.inventory.filter((item) => item.count > 0);
    emit('items_updated', {});
};

/** Every Learn the game was asked for */
let sent = [];
/** The level each ability reaches per book, to draw the level change */
function answer({ hrid, count } = sent[sent.length - 1]) {
    const { abilityHrid } = DETAILS[hrid].abilityBookDetail;
    let owned = state.abilities.find((ability) => ability.abilityHrid === abilityHrid);
    const took = owned ? count : 1;
    setCount(hrid, held(hrid) - took);
    if (!owned) state.abilities.push((owned = { abilityHrid, level: 1, experience: 0 }));
    else Object.assign(owned, { level: owned.level + took, experience: owned.experience + 500 * took });
    fire('abilities_updated', { type: 'abilities_updated', endCharacterAbilities: [{ characterID: 7, ...owned }] });
}

/** Learn's label and state, as the game draws them */
let learnLabel;
const menus = () => [...document.querySelectorAll('[class*="Item_actionMenu"]')];

const recordWrong = (button) => () => sent.push({ wrong: button.textContent });

function buildMenu(hrid) {
    const menu = document.createElement('div');
    menu.className = 'Item_actionMenu__x';
    menu.innerHTML = `
        <div class="Item_itemInfo__x"><span class="Item_count__x">${held(hrid)}</span><span class="Item_name__x">${DETAILS[hrid].name}</span><span class="Item_enhancementLevel__x"></span></div>
        <div class="Item_amountInputContainer__x"><input value="${held(hrid)}">
            <div><button class="Button_button__x">1</button><button class="Button_button__x">All</button></div>
        </div>
        <button class="Button_button__x learn"></button>
        <button class="Button_button__x">Alchemize</button>
        <button class="Button_button__x">Link to Chat</button>
    `;
    const learn = menu.querySelector('.learn');
    learn.textContent = learnLabel(hrid);
    if (learn.textContent.includes('Cannot')) learn.disabled = true;
    learn._onClick = () => {
        sent.push({ hrid, count: Number(menu.querySelector('input').value) });
        menu.remove();
    };
    for (const other of menu.querySelectorAll('button')) {
        if (other !== learn) other._onClick = recordWrong(other);
    }
    document.body.appendChild(menu);
}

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

function clickAway(event) {
    if (event.target.closest?.('[class*="Item_actionMenu"]')) return;
    menus().forEach((menu) => menu.remove());
}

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
const role = (name) =>
    name === 'note'
        ? document.querySelector('.toolasha-ct-section-header [data-role="walk-note"]')
        : panel().querySelector(`[data-role="${name}"]`);
const label = () => role('open').textContent;
const note = () => role('note')?.textContent ?? '';
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
function tap(el, detail = 1) {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
    }
}
const press = async () => {
    tap(role('open'));
    await tick(2000);
};

let header = null;
function drawHeader(entries, className = 'toolasha-ct-books-btn') {
    header?.remove();
    const tab = {
        id: 't1',
        name: 'Books',
        open: false,
        children: [],
        readBooksButton: true,
        openLootButton: true,
        items: entries,
    };
    const ui = Object.assign(Object.create(CustomTabsUI.prototype), {
        _config: { version: 1, tabs: [tab] },
        _injectedEls: [],
        _headerTotals: [],
    });
    const holder = document.createElement('div');
    ui._injectSectionHeader(holder, tab, 0, new Map(), 0);
    header = holder.firstElementChild;
    document.body.appendChild(header);
    return header.querySelector(`.${className}`);
}
const start = async (entries = [INVINCIBLE, FIREBALL]) => {
    tap(drawHeader(entries));
    await tick(2000);
};
const headerText = () => header.querySelector('.toolasha-ct-books-btn').textContent;

beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    header = null;
    sent = [];
    learnLabel = (hrid) =>
        state.abilities.some((a) => a.abilityHrid === DETAILS[hrid].abilityBookDetail.abilityHrid)
            ? `Learn (+${held(hrid) * 500} XP)`
            : 'Learn (New Ability)';
    Object.assign(state, {
        charId: 7,
        details: DETAILS,
        abilities: [{ abilityHrid: '/abilities/fireball', level: 5, experience: 100 }],
        skills: [{ skillHrid: '/skills/magic', level: 40 }],
        actions: [],
        locked: new Set(),
        favorite: new Set(),
        prices: {},
        dmHandlers: new Map(),
        wsHandlers: new Map(),
    });
    state.otherWalk.active = false;
    state.craftingWalk.active = false;
    hold({ [INVINCIBLE]: 10, [FIREBALL]: 9, [HEAL]: 1, [LOCKED]: 3, [CHEST]: 2 });
    installRoot();
    buildInventory([INVINCIBLE, FIREBALL, HEAL, LOCKED, CHEST]);
    document.addEventListener('mousedown', clickAway);
});

afterEach(() => {
    walk.reset();
    lootWalk.reset();
    document.removeEventListener('mousedown', clickAway);
    vi.useRealTimers();
});

describe('what can be read', () => {
    test('held books only; a level requirement, Lock and Favorite are left out with the reason', () => {
        state.favorite.add(HEAL);
        state.locked.add(FIREBALL);
        const { items, skipped } = classifyBookEntries([CHEST, INVINCIBLE, INVINCIBLE, FIREBALL, HEAL, LOCKED]);
        expect(items.map((item) => item.hrid)).toEqual([INVINCIBLE]);
        expect(skipped.map((item) => item.reason)).toEqual(['marked Lock', 'marked Favorite', 'needs Magic 90']);
    });

    test('no button for a tab with nothing to read, or with the button off', () => {
        expect(drawHeader([CHEST, LOCKED])).toBeNull();
        expect(drawHeader([INVINCIBLE]).title).toContain('Reading uses the books up');
    });
});

describe('two presses per book', () => {
    test('the first press reads nothing, and no second click of a double click counts', async () => {
        const button = drawHeader([FIREBALL]);
        tap(button);
        tap(document.querySelector(`#${PANEL_ID} [data-role="open"]`), 2);
        await tick(2000);
        expect(sent).toEqual([]);
        expect(label()).toBe('Read 9 · 1/1');
        expect(role('open').title).toContain('Reading uses the books up');
        expect(menus()[0].querySelector('input').value).toBe('9');
    });

    test('a held Enter on Next does not go on to read the next book', async () => {
        await start([FIREBALL, HEAL]);
        await press();
        answer();
        expect(label()).toBe('Next · 2/2');
        // What a browser does with a held Enter: a keydown per repeat, each clicking unless it is prevented
        for (let i = 0; i < 40; i++) {
            const key = new KeyboardEvent('keydown', {
                key: 'Enter',
                repeat: i > 0,
                bubbles: true,
                cancelable: true,
            });
            if (role('open').dispatchEvent(key)) tap(role('open'), 0);
            await tick(50);
        }
        await tick(2000);
        expect(label()).toBe('Read 1 · 2/2');
        expect(sent).toHaveLength(1);
    });

    test('a learned ability: Read presses Learn once, then Next brings up the next book, then Done', async () => {
        await start([FIREBALL, HEAL]);
        await press();
        expect(sent).toEqual([{ hrid: FIREBALL, count: 9 }]);
        answer();
        expect(label()).toBe('Next · 2/2');
        await press();
        expect(label()).toBe('Read 1 · 2/2');
        expect(sent).toHaveLength(1);
        await press();
        answer();
        expect(label()).toBe('Done · 2/2');
        await press();
        expect(walk.active).toBe(false);
        expect(note()).toBe('Read 10 books · 2 abilities');
        expect(role('note').title).toContain('Fireball: Lv 5 → 14');
        expect(role('note').title).toContain('Heal: learned, Lv 1');
    });

    test('a new ability with ten books takes four presses: one book, then the other nine', async () => {
        await start([INVINCIBLE, FIREBALL]);
        await press();
        expect(sent).toEqual([{ hrid: INVINCIBLE, count: 10 }]);
        answer();
        expect(label()).toBe('Read 9 more · 1/2');
        await press();
        expect(sent).toHaveLength(1);
        expect(label()).toBe('Read 9 · 1/2');
        await press();
        expect(sent[1]).toEqual({ hrid: INVINCIBLE, count: 9 });
        answer();
        expect(label()).toBe('Next · 2/2');
        tap(role('stop'));
        expect(note()).toBe('Read 10 books · 1 ability');
        expect(role('note').title).toContain('Invincible: learned, Lv 10');
    });

    test('a drop before the press fixes the box first; a drop during the wait is counted', async () => {
        await start([FIREBALL]);
        setCount(FIREBALL, 10);
        await tick(10);
        await press();
        expect(sent).toEqual([{ hrid: FIREBALL, count: 10 }]);
        setCount(FIREBALL, 11);
        answer();
        // 11 held, 10 sent: the counted read is 10 and the dropped book is left
        expect(walk.opened.map((item) => item.count)).toEqual([10]);
        expect(label()).toBe('Read 1 more · 1/1');
        expect(sent).toHaveLength(1);
    });

    test('an abilities message with the stack unchanged is not a read', async () => {
        await start([INVINCIBLE]);
        expect(label()).toBe('Read 1 of 10 · 1/1');
        expect(note()).toBe('');
        await press();
        fire('abilities_updated', {
            endCharacterAbilities: [{ abilityHrid: '/abilities/invincible', level: 1, experience: 0 }],
        });
        expect(walk.opened).toEqual([]);
        answer();
        expect(walk.opened.map((item) => item.count)).toEqual([1]);
    });

    test('a count in the thousands is read once', async () => {
        hold({ [FIREBALL]: 3155 });
        await start([FIREBALL]);
        await press();
        answer();
        await press();
        expect(note()).toBe('Read 3,155 books · 1 ability');
    });

    test("the game's own Learn counts; a sale does not", async () => {
        await start([FIREBALL, HEAL]);
        answer({ hrid: FIREBALL, count: 9 });
        expect(label()).toBe('Next · 2/2');
        await press();
        setCount(HEAL, 0);
        await tick(3000);
        expect(note()).toBe('Heal: not in the inventory');
        tap(role('stop'));
        expect(note()).toBe('Read 9 books · 1 ability · 1 left out (not in the inventory)');
    });

    test('no reply is said, and the next press can try again', async () => {
        await start([FIREBALL]);
        await press();
        await tick(4000);
        expect(note()).toBe('no answer, press again');
        expect(sent).toHaveLength(1);
    });

    test('a popup without "1" after the box is not guessed at', async () => {
        await start([FIREBALL]);
        menus()[0].querySelector('button').remove();
        await press();
        expect(sent).toEqual([]);
        expect(note()).toBe("press the game's Learn");
    });

    test('Learn disabled outside a fight leaves the book out, in the game’s words', async () => {
        learnLabel = () => 'Learn (Cannot During Combat)';
        await start([FIREBALL, HEAL]);
        await press();
        expect(sent).toEqual([]);
        expect(note()).toBe('Fireball: the game\'s button says "Learn (Cannot During Combat)"');
        expect(label()).toBe('Next · 2/2');
    });

    test('Learn disabled in a labyrinth is the fight there: the book stays, and reads once it is over', async () => {
        state.actions = [{ actionHrid: '/actions/labyrinth/explore', ordinal: 0, isDone: false }];
        const usual = learnLabel;
        learnLabel = () => 'Learn (Cannot During Combat)';
        await start([FIREBALL, HEAL]);
        await press();
        expect(sent).toEqual([]);
        expect(note()).toBe("can't read in combat");
        expect(label()).toContain('1/2');
        learnLabel = usual;
        menus().forEach((menu) => menu.remove());
        await press();
        await tick(2000);
        await press();
        expect(sent).toHaveLength(1);
    });

    test('books left out at the start are counted with their reasons', async () => {
        state.locked.add(HEAL);
        await start([FIREBALL, LOCKED, HEAL]);
        await press();
        answer();
        await press();
        expect(note()).toBe('Read 9 books · 1 ability · 2 left out (1 needs Magic 90, 1 marked Lock)');
    });

    test('the same book in two tabs: the second tab has nothing once it is read', async () => {
        await start([FIREBALL]);
        await press();
        answer();
        await press();
        expect(drawHeader([FIREBALL, HEAL])).not.toBeNull();
        tap(header.querySelector('.toolasha-ct-books-btn'));
        await tick(2000);
        expect(label()).toBe('Read 1 · 1/1');
    });
});

describe('the order of the books', () => {
    const order = () => walk.steps.map((step) => step.hrid);

    test('the most expensive stack first, not the dearest book; the bid stands in, no price goes last', () => {
        // 9 × 40 = 360, 10 × 30 = 300, 1 × 200 = 200
        state.prices = { [INVINCIBLE]: { ask: 30, bid: 20 }, [FIREBALL]: { ask: null, bid: 40 }, [HEAL]: { ask: 200 } };
        walk.start({ entries: [HEAL, INVINCIBLE, FIREBALL] });
        expect(order()).toEqual([FIREBALL, INVINCIBLE, HEAL]);
        walk.reset();
        delete state.prices[FIREBALL];
        walk.start({ entries: [FIREBALL, HEAL, INVINCIBLE] });
        expect(order()).toEqual([INVINCIBLE, HEAL, FIREBALL]);
    });

    test('a tab sorted by value keeps the order it shows', () => {
        state.prices = { [INVINCIBLE]: { ask: 30 }, [FIREBALL]: { ask: 40 }, [HEAL]: { ask: 200 } };
        walk.start({ entries: [HEAL, INVINCIBLE, FIREBALL], sorted: true });
        expect(order()).toEqual([HEAL, INVINCIBLE, FIREBALL]);
    });
});

describe('after the last book', () => {
    const finish = async () => {
        await start([FIREBALL]);
        await press();
        answer();
        expect(label()).toBe('Done · 1/1');
    };

    test('Done stays for a second click, then the walk ends by itself and sums up', async () => {
        await finish();
        await tick(1500);
        expect(label()).toBe('Done · 1/1');
        // A popup the player opened meanwhile is theirs
        buildMenu(HEAL);
        await tick(1000);
        expect(walk.active).toBe(false);
        expect(panel()).toBeNull();
        expect(note()).toBe('Read 9 books · 1 ability');
        expect(menus()).toHaveLength(1);
        expect(sent).toHaveLength(1);
    });

    test('Open loot starts at once over a finished walk, but not over one with a book left', async () => {
        await finish();
        expect(lootWalk.start({ entries: [CHEST] }).started).toBe(true);
        expect(walk.active).toBe(false);
        expect(panel().dataset.kind).toBe('loot');
        lootWalk.reset();
        hold({ [FIREBALL]: 9, [HEAL]: 1, [CHEST]: 2 });
        await start([FIREBALL, HEAL]);
        await press();
        answer();
        expect(label()).toBe('Next · 2/2');
        expect(lootWalk.start({ entries: [CHEST] }).message).toBe('Stop the Read books walk first.');
    });

    test('a book with copies left to read does not end by itself', async () => {
        await start([INVINCIBLE]);
        await press();
        answer();
        await tick(10_000);
        expect(walk.active).toBe(true);
        expect(label()).toBe('Read 9 more · 1/1');
    });

    test('the alchemy or crafting walk starting ends it, with nothing said', async () => {
        for (const other of [state.otherWalk, state.craftingWalk]) {
            await finish();
            expect(panel().dataset.active).toBe('false');
            other.active = true;
            await tick(300);
            expect(walk.active).toBe(false);
            expect(note()).toBe('');
            other.active = false;
            hold({ [FIREBALL]: 9 });
        }
    });
});

describe('combat, switching and other walks', () => {
    const fight = [{ actionHrid: '/actions/combat/fly', ordinal: 0, isDone: false }];

    test('nothing starts during combat', async () => {
        state.actions = fight;
        await start();
        expect(headerText()).toBe("Can't read books during combat.");
        expect(panel()).toBeNull();
        expect(sent).toEqual([]);
    });

    test('combat starting mid-walk is said beside the button and nothing is sent', async () => {
        await start();
        state.actions = fight;
        emit('actions_updated');
        expect(note()).toContain("can't read in combat");
        await press();
        expect(sent).toEqual([]);
        expect(label()).toBe('Read 1 of 10 · 1/2');
        state.actions = [];
        emit('actions_updated');
        expect(note()).toBe('');
    });

    test('a character switch mid-wait ends it, and the late answer counts for nothing', async () => {
        await start();
        await press();
        state.charId = 8;
        emit('character_switching');
        expect(panel()).toBeNull();
        answer();
        expect(walk.opened).toEqual([]);
        expect(state.wsHandlers.get('abilities_updated').size).toBe(0);
    });

    test('one walk at a time, between books, loot, alchemy and crafting', async () => {
        state.otherWalk.active = true;
        await start();
        expect(headerText()).toBe('Stop the alchemy walk first.');
        state.otherWalk.active = false;
        await start();
        expect(lootWalk.start({ entries: [CHEST] }).message).toBe('Stop the Read books walk first.');
        expect(panel().dataset.kind).toBe('books');
        walk.reset();
        expect(lootWalk.start({ entries: [CHEST] }).started).toBe(true);
        expect(walk.start({ entries: [FIREBALL] }).message).toBe('Stop the Open loot walk first.');
    });

    test('a crafting walk started meanwhile takes the presses', async () => {
        await start();
        state.craftingWalk.active = true;
        await press();
        expect(sent).toEqual([]);
        expect(walk.active).toBe(false);
    });
});

describe('the stored field', () => {
    test('off stores nothing; on survives an import', () => {
        const base = data.addTab({ version: 1, tabs: [] }, null, 'Books');
        const on = data.setTabReadBooksButton(base.config, base.tabId, true);
        expect(on.tabs[0].readBooksButton).toBe(true);
        expect(data.sanitizeImportedConfig(on).tabs[0].readBooksButton).toBe(true);
        const off = data.setTabReadBooksButton(on, base.tabId, false);
        expect(Object.hasOwn(off.tabs[0], 'readBooksButton')).toBe(false);
    });

    test('a sync merge in either order keeps it', async () => {
        const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'Books').config;
        const id = base.tabs[0].id;
        const later = () => vi.advanceTimersByTimeAsync(5);
        await later();
        const turnedOn = data.setTabReadBooksButton(base, id, true);
        // A later item edit on the other device stamps the tab: the button still follows the copy that set it
        await later();
        const itemAdded = data.addItem(base, id, FIREBALL);
        const fold = mergeForKey('settings', 'c1_inventoryTabs_config').mergeForPull;
        for (const merged of [fold(turnedOn, itemAdded), fold(itemAdded, turnedOn)]) {
            expect(data.findTab(merged, id).tab.readBooksButton).toBe(true);
            expect(data.findTab(merged, id).tab.items).toEqual([FIREBALL]);
        }
    });
});

describe('the controls and the tab name', () => {
    const LINE = 20;
    let original;
    let width;
    let before;

    /** The header laid out as the browser does it: chevron, other buttons, this button, the name, wrapping if told to */
    function rectOf(el) {
        const make = (left, top, w, h) => ({ left, top, width: w, height: h, right: left + w, bottom: top + h });
        if (el.closest(`#${PANEL_ID}`)) {
            if (el.dataset.role === 'open') return make(0, 0, parseFloat(el.style.width) || 150, 18);
            if (el.dataset.role === 'skip') return make(0, 0, el.hidden ? 0 : 30, 18);
            if (el.dataset.role === 'stop') return make(0, 0, 20, 18);
            if (el.dataset.role === 'note' || el.id) return make(0, 0, 200, 16);
        }
        if (!header?.contains(el)) return make(0, 0, 0, 0);
        const css = getComputedStyle(header);
        const buttonWidth = parseFloat(getComputedStyle(header.querySelector('.toolasha-ct-books-btn')).width) || 66;
        const wraps = css.flexWrap === 'wrap';
        let left = 30 + before;
        let row = 0;
        if (wraps && left + buttonWidth > width) [left, row] = [10, 1];
        const button = make(left, 300 + row * LINE, buttonWidth, 18);
        let nameLeft = button.right + 6;
        if (wraps && nameLeft + 64 > width) [nameLeft, row] = [10, row + 1];
        if (el.matches('.toolasha-ct-books-btn')) return button;
        if (el.matches('.toolasha-ct-section-name')) return make(nameLeft, 300 + row * LINE, 60, 18);
        if (el === header) return make(0, 298, width, (row + 1) * LINE + (parseFloat(css.paddingBottom) || 2));
        return make(0, 0, 0, 0);
    }

    beforeEach(() => {
        original = HTMLElement.prototype.getBoundingClientRect;
        HTMLElement.prototype.getBoundingClientRect = function () {
            return rectOf(this);
        };
        before = 0;
    });
    afterEach(() => {
        HTMLElement.prototype.getBoundingClientRect = original;
        window.innerWidth = 1024;
    });

    const name = () => header.querySelector('.toolasha-ct-section-name').getBoundingClientRect();
    const button = () => header.querySelector('.toolasha-ct-books-btn').getBoundingClientRect();
    const at = () => ({ left: parseFloat(panel().style.left), top: parseFloat(panel().style.top) });
    const controlsEnd = () => at().left + parseFloat(role('open').style.width) + 4 + 30 + 4 + 20;
    test.each([
        ['a wide window', 1024, 0],
        ['a 412 px phone', 412, 0],
        ['a 412 px phone with two more buttons before it', 412, 160],
        ['a 390 px phone where the widened button takes the next line', 390, 160],
    ])('%s: neither the controls nor the summary covers the name or a tile', async (_title, windowWidth, others) => {
        window.innerWidth = width = windowWidth;
        before = others;
        await start([FIREBALL, INVINCIBLE]);
        const clear = () => {
            expect(at()).toEqual({ left: button().left, top: button().top });
            expect(controlsEnd()).toBeLessThanOrEqual(windowWidth);
            if (name().top === at().top) expect(controlsEnd()).toBeLessThanOrEqual(name().left);
        };
        clear();
        // A redraw of the header, as after every read, keeps the room
        drawHeader([FIREBALL, INVINCIBLE]);
        clear();

        await press();
        answer();
        clear();
        tap(role('stop'));
        expect(note()).toContain('Read 9 books');
        expect(role('note').parentElement).toBe(header);
        expect(button().width).toBe(66);

        // Pressed away: the header is as it was
        tap(role('note'));
        expect(panel()).toBeNull();
        expect(document.getElementById('mwi-tab-walk-room')).toBeNull();
    });

    test('a state said mid-walk stands on a line of the header, not over the tiles', async () => {
        window.innerWidth = width = 412;
        await start([FIREBALL]);
        const placed = at();
        const rules = document.getElementById('mwi-tab-walk-room').textContent;
        expect(role('note').parentElement).toBe(header);
        expect(note()).toBe('');
        menus().forEach((menu) => menu.remove());
        await press();
        // On the line the header has had since the start: nothing moved for it
        expect(role('note').parentElement).toBe(header);
        expect(note()).not.toBe('');
        expect(at()).toEqual(placed);
        expect(document.getElementById('mwi-tab-walk-room').textContent).toBe(rules);
    });

    test('a phone turned mid-walk: the controls follow the header, and a height change moves nothing', async () => {
        window.innerWidth = width = 900;
        before = 160;
        await start([FIREBALL]);
        expect(at().left).toBe(190);
        window.dispatchEvent(new Event('resize'));
        expect(at().left).toBe(190);
        window.innerWidth = width = 390;
        window.dispatchEvent(new Event('resize'));
        expect(at()).toEqual({ left: 10, top: 320 });
    });
});
