/** @vitest-environment happy-dom
 *
 * The player's Auto / List / Now choice per item and level, driven through the strip's own buttons and the real
 * step flow: Bulk Sell, the order book, the form it opens, Confirm.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const SWORD = '/items/sword';
const CHIP = 'mwi-bulk-sell-chip';

const settings = vi.hoisted(() => ({}));
const game = vi.hoisted(() => ({ id: 'alice', items: [], details: {}, favorite: new Set() }));
/** An in-memory settings store with the parts of the real one the choices use */
const store = vi.hoisted(() => ({
    data: new Map(),
    unreadable: false,
    failWrites: false,
    writes: 0,
    remote: new Set(),
}));
const world = vi.hoisted(() => ({
    opened: [],
    sales: [],
    navigations: 0,
    noSellButton: false,
    noListButton: false,
    lastBooks: null,
    price: null,
    usual: null,
    onModal: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings[key],
        setSetting: () => {},
        getSettingValue: (key, fallback) => settings[key] ?? fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.id,
        getInitClientData: () => ({ itemDetailMap: game.details }),
        getCurrentActions: () => [],
        getItemDetails: () => null,
        getLastOrderBooks: () => (world.lastBooks ? { marketItemOrderBooks: world.lastBooks } : null),
        get characterItems() {
            return game.items;
        },
        isItemLocked: () => false,
        isItemFavorite: (hrid) => game.favorite.has(hrid),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, register: () => () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        tryGet: async (key) => {
            if (store.unreadable) return null;
            return store.data.has(key)
                ? { found: true, value: structuredClone(store.data.get(key)) }
                : { found: false, value: null };
        },
        update: async (key, mutate) => {
            if (store.failWrites) return null;
            const next = mutate(structuredClone(store.data.get(key)), store.data.has(key));
            if (next === undefined) return { written: false, value: store.data.get(key) };
            store.data.set(key, structuredClone(next));
            store.writes += 1;
            return { written: true, value: structuredClone(next) };
        },
        onWrite: (listener) => {
            store.remote.add(listener);
            return () => store.remote.delete(listener);
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../inventory/watchlist.js', () => ({ watchlistEntries: () => [] }));
vi.mock('../inventory/custom-tabs/custom-tabs-data.js', () => ({
    loadConfig: async () => ({ tabs: [] }),
    findTab: () => null,
    collectTabItems: () => new Set(),
    collectItemsAboveTab: () => new Set(),
    marksOf: () => [],
    picksShown: () => true,
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], whenReady: async () => true },
}));
vi.mock('../../utils/material-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateQueuedMaterialsForAction: () => new Map(),
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    ensureReservationsLoaded: async () => {},
    reservationsReadable: () => true,
    reservedElsewhere: () => 0,
    reservationDetail: () => ({ total: 0, byOwner: [] }),
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    clampToBand: (price) => price ?? null,
    usualPriceBounds: () => world.usual,
    listingPastLowAsk: () => null,
    followedSellPrice: (book) => book?.asks?.[0]?.price ?? 0,
    priceIncrement: () => 1,
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: () => {
        world.navigations += 1;
    },
    insertTabInOrder: () => {},
}));
vi.mock('../../utils/react-click.js', () => ({
    clickThroughReact: (element) => {
        element.click();
        return 'react';
    },
}));
vi.mock('./marketplace-shortcuts.js', () => {
    /** A sell form shaped like the game's, for the item the step in hand is on */
    const open = (header) => {
        const { itemHrid, enhancementLevel } = world.current();
        const modal = document.createElement('div');
        modal.className = 'Modal_modalContainer__a';
        const level = enhancementLevel
            ? `<div><div>Enhancement Level</div><div><input value="${enhancementLevel}"></div></div>`
            : '';
        modal.innerHTML =
            `<div class="MarketplacePanel_header__a">${header}</div>` +
            `<svg><use href="/items.svg#${itemHrid.split('/').pop()}"></use></svg>${level}` +
            '<div class="MarketplacePanel_quantityInputs__a"><input value="0"></div>' +
            `<div class="MarketplacePanel_priceInputs__a"><input value="${world.price ?? ''}"></div>` +
            '<button class="Modal_closeButton__a">x</button>' +
            '<button class="confirm">Post Sell Order</button>';
        modal.querySelector('.Modal_closeButton__a').addEventListener('click', () => modal.remove());
        modal.querySelector('.confirm').addEventListener('click', () => {
            world.sales.push({
                route: header === 'Sell Now' ? 'now' : 'list',
                itemHrid,
                enhancementLevel,
                price: modal.querySelector('.MarketplacePanel_priceInputs__a input')?.value,
            });
            modal.remove();
        });
        document.body.appendChild(modal);
        world.onModal(modal);
    };
    return {
        default: {
            clickInstantActionButton: async () => {
                if (world.noSellButton) throw new Error('Timeout');
                world.opened.push('now');
                open('Sell Now');
            },
            clickListingButton: async () => {
                if (world.noListButton) throw new Error('Timeout');
                world.opened.push('list');
                open('Sell Listing');
            },
            findQuantityInput: (modal) => modal.querySelector('div[class*="MarketplacePanel_quantityInputs"] input'),
        },
    };
});

const { default: bulkSell } = await import('./bulk-sell-assistant.js');
const { default: sellChoices, mergeSellChoiceRecords } = await import('./bulk-sell-choices.js');
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

world.current = () => bulkSell.current;
world.onModal = (modal) => bulkSell._onModal(modal);

const KEY = 'bulkSellChoices_alice';
const stack = (itemHrid, count = 100, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: '/item_locations/inventory',
});
const rows = (list) => list.map(([price, quantity]) => ({ price, quantity }));
const record = (items, extra = {}) => ({ v: 1, items, ...extra });
const chosen = (choice, at = 1000) => ({ choice, at });

const part = (name) => document.querySelector(`.${CHIP}-${name}`);
const detail = () => part('detail').textContent;
const headline = () => part('status').textContent;
const pressed = () => document.querySelector(`.${CHIP}-choice button[aria-pressed="true"]`)?.textContent;
const wait = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);

/** Press a strip button and let what it starts settle */
async function press(name) {
    part(name).click();
    await wait();
}
/** Its form replaced, and long enough for the main button to take a press again */
const choose = async (choice) => {
    await press(`choice-${choice}`);
    await wait(700);
};

/** The game's order book for the step in hand, then the form it leads to */
async function book(asks = [[100, 50]], bids = [[90, 1000]]) {
    const orderBooks = [];
    orderBooks[bulkSell.current.enhancementLevel] = { asks: rows(asks), bids: rows(bids) };
    bulkSell._onOrderBook({ marketItemOrderBooks: { itemHrid: bulkSell.current.itemHrid, orderBooks } });
    await wait();
}

/** Bulk Sell from the strip to the first item's order book */
async function start(asks, bids) {
    await press('main');
    await book(asks, bids);
}

/** The player typing a price into the open form, and the strip taking it up */
async function type(price) {
    const input = document.querySelector('[class*="MarketplacePanel_priceInputs"] input');
    input.value = String(price);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
}

/** Change one of the step's order book figures without a new step */
const sold = () => world.sales.map((sale) => sale.route);

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    for (const key of Object.keys(settings)) delete settings[key];
    for (const key of ['SupplyRatio', 'QueueDays', 'MinListingValue', 'MaxSpreadPct', 'MinPatientPremium']) {
        settings[`market_bulkSell${key}`] = 0;
    }
    settings.market_bulkSellAssistant = true;
    game.id = 'alice';
    game.items = [stack(CHEESE)];
    game.details = {
        [CHEESE]: { name: 'Cheese', isTradable: true, sellPrice: 5 },
        [MILK]: { name: 'Milk', isTradable: true, sellPrice: 5 },
        [SWORD]: { name: 'Sword', isTradable: true, sellPrice: 5 },
        '/items/bound': { name: 'Bound', isTradable: false },
    };
    game.favorite = new Set();
    world.lastBooks = null;
    Object.assign(store, { unreadable: false, failWrites: false, writes: 0 });
    store.data.clear();
    Object.assign(world, {
        opened: [],
        sales: [],
        navigations: 0,
        noSellButton: false,
        noListButton: false,
        price: 100,
        usual: null,
    });
    bulkSell.holdProviders = new Map();
    bulkSell.selectedTabId = 'all';
    bulkSell.statusExpanded = false;
    bulkSell.queue = [];
    bulkSell.chip = null;
    bulkSell._buildPanel();
});

afterEach(async () => {
    bulkSell._stop('');
    bulkSell._removePanel();
    document.body.textContent = '';
    sellChoices.stop();
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
});

/** The rules that would sell now: the stack is worth less than the minimum */
const rulesSayNow = () => {
    settings.market_bulkSellMinListingValue = 1_000_000;
};

describe('the choice against the rules', () => {
    test('the buttons are hidden with no step in hand and show Auto on a new item', async () => {
        expect(part('choice').style.display).toBe('none');
        await start();
        expect(part('choice').style.display).toBe('inline-flex');
        expect(pressed()).toBe('Auto');
        expect(world.opened).toEqual(['list']);
        expect(detail()).not.toContain('your choice');
    });

    test('Now sells to the buy order where the rules would list, with one press and no request', async () => {
        await start();
        await choose('now');
        expect(world.opened).toEqual(['list', 'now']);
        expect(document.querySelectorAll('[class*="Modal_modalContainer"]')).toHaveLength(1);
        expect(world.navigations).toBe(1);
        expect(world.sales).toEqual([]);
        expect(pressed()).toBe('Now');
        expect(headline()).toContain('Insta-sell');
        part('main').click();
        part('main').click();
        await wait();
        expect(sold()).toEqual(['now']);
        expect(store.data.get(KEY).items[CHEESE].choice).toBe('now');
    });

    test.each([
        ['supply', { market_bulkSellSupplyRatio: 1 }],
        ['queue age', { market_bulkSellQueueDays: 2 }],
        ['stack value', { market_bulkSellMinListingValue: 1_000_000 }],
        ['spread', { market_bulkSellMaxSpreadPct: 50 }],
        ['patient premium', { market_bulkSellMinPatientPremium: 1_000_000 }],
    ])('List lists against the %s rule', async (_rule, rule) => {
        Object.assign(settings, rule);
        await press('main');
        const orderBooks = [
            {
                asks: [{ price: 100, quantity: 5000, createdTimestamp: '2026-01-01T00:00:00Z' }],
                bids: rows([[90, 1000]]),
            },
        ];
        bulkSell._onOrderBook({ marketItemOrderBooks: { itemHrid: CHEESE, orderBooks } });
        await wait();
        expect(world.opened).toEqual(['now']);
        await choose('list');
        expect(world.opened).toEqual(['now', 'list']);
        expect(detail()).toContain('Your choice: list');
        await press('main');
        expect(sold()).toEqual(['list']);
    });

    test('Auto again re-decides by the rules and leaves a dated deletion', async () => {
        rulesSayNow();
        await start();
        await choose('list');
        await choose('auto');
        expect(world.opened).toEqual(['now', 'list', 'now']);
        expect(pressed()).toBe('Auto');
        expect(store.data.get(KEY).items[CHEESE]).toEqual({ choice: null, at: expect.any(Number) });
    });

    test('a choice that agrees with the rules leaves the open form alone', async () => {
        await start();
        const form = document.querySelector('[class*="Modal_modalContainer"]');
        await choose('list');
        expect(document.querySelector('[class*="Modal_modalContainer"]')).toBe(form);
        expect(world.opened).toEqual(['list']);
        expect(detail()).toContain('Your choice: list');
    });

    test('the choice is remembered for the item at its level only', async () => {
        game.items = [stack(SWORD, 3, 5), stack(SWORD, 3, 0)];
        store.data.set(KEY, record({ [`${SWORD}+5`]: chosen('now') }));
        // +0 sorts first on a tie
        await start();
        expect(bulkSell.current.enhancementLevel).toBe(0);
        expect(pressed()).toBe('Auto');
        expect(world.opened).toEqual(['list']);
        await press('skip');
        await book();
        expect(bulkSell.current.enhancementLevel).toBe(5);
        expect(pressed()).toBe('Now');
        expect(world.opened).toEqual(['list', 'now']);
    });

    test('two stacks of one item, and Retry, go by the one choice', async () => {
        game.items = [stack(CHEESE, 40), stack(CHEESE, 60)];
        await start();
        await choose('now');
        await press('retry');
        await book();
        expect(world.opened.at(-1)).toBe('now');
        await press('skip');
        await book();
        expect(world.opened.at(-1)).toBe('now');
        expect(pressed()).toBe('Now');
    });

    test('two items each keep their own', async () => {
        game.items = [stack(CHEESE), stack(MILK)];
        await start();
        await choose('now');
        await press('skip');
        await book();
        expect(bulkSell.current.itemHrid).toBe(MILK);
        expect(pressed()).toBe('Auto');
        expect(world.opened.at(-1)).toBe('list');
    });

    test('Skip, then the item coming up again, keeps the choice', async () => {
        await start();
        await choose('now');
        await press('skip');
        await press('main');
        await press('main');
        await book();
        expect(pressed()).toBe('Now');
        expect(world.opened.at(-1)).toBe('now');
    });

    test('a change of mind before the order book arrives is what the step is decided by', async () => {
        await press('main');
        await choose('now');
        await book();
        expect(world.opened).toEqual(['now']);
    });
});

describe('where safety or the book stops a choice', () => {
    test('Now with only bids far below the usual price lists, and says why', async () => {
        world.usual = { floor: 50, ceiling: 500, warning: null };
        await start([[100, 5]], [[2, 1000]]);
        await choose('now');
        expect(world.opened).toEqual(['list']);
        expect(detail()).toContain('Now: the buy orders are far below the usual price, so this lists instead');
        expect(headline().startsWith('⚠')).toBe(true);
    });

    test('Now walks the book only over bids above the floor', async () => {
        world.usual = { floor: 50, ceiling: 500, warning: null };
        await start(
            [[100, 5]],
            [
                [90, 10],
                [2, 1000],
            ]
        );
        await choose('now');
        expect(bulkSell.decision).toMatchObject({ insta: true, price: 90 });
    });

    test('Now refuses a form holding a price below the floor', async () => {
        world.usual = { floor: 50, ceiling: 500, warning: null };
        await start();
        await choose('now');
        await type(3);
        part('main').click();
        expect(detail()).toContain('far below the usual price');
        await wait(100);
        expect(world.sales).toEqual([]);
    });

    test('Now with no buy order lists and says so', async () => {
        await start([[100, 5]], []);
        await choose('now');
        expect(world.opened).toEqual(['list']);
        expect(detail()).toContain('Now: there is no buy order, so this lists instead');
    });

    test('Now with no Sell button lists and says so', async () => {
        world.noSellButton = true;
        await start();
        await choose('now');
        expect(world.opened.at(-1)).toBe('list');
        expect(detail()).toContain('Now: the game showed no Sell button, so this lists instead');
    });

    test.each([
        ['only a buy order', [[90, 1000]]],
        ['an empty book', []],
    ])('List with no sell offer (%s) opens a listing and posts nothing until a price is typed', async (_case, bids) => {
        rulesSayNow();
        world.price = 90;
        store.data.set(KEY, record({ [CHEESE]: chosen('list') }));
        await start([], bids);
        expect(world.opened).toEqual(['list']);
        expect(headline()).toContain('nobody is selling this, so set your own price');
        await press('main');
        expect(world.sales).toEqual([]);
        await type(150);
        await press('main');
        expect(world.sales).toMatchObject([{ route: 'list', price: '150' }]);
    });

    test('List with no sell offer does not take a typed price that sells into the buy order', async () => {
        store.data.set(KEY, record({ [CHEESE]: chosen('list') }));
        await start([], [[90, 1000]]);
        await type(90);
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('would sell straight to the buy order at 90');
    });

    test('List refuses a form filled at or under the buy order', async () => {
        world.price = 90;
        await start();
        await choose('list');
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('would sell straight to the buy order');
    });

    test('List chosen before the order book arrives never sells, and skips when none comes', async () => {
        rulesSayNow();
        await press('main');
        await choose('list');
        await press('main');
        await wait(5000);
        expect(world.opened).toEqual([]);
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('no market data');
    });

    test('List is never pressed on a sell-now step, however the step got there', async () => {
        rulesSayNow();
        await start();
        bulkSell.current.choice = 'list';
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('List is chosen, but this step sells to the buy orders');
    });

    test('a List that could not be saved still holds through Retry', async () => {
        rulesSayNow();
        await start();
        store.failWrites = true;
        await choose('list');
        await press('retry');
        await book();
        expect(world.opened.at(-1)).toBe('list');
        expect(pressed()).toBe('List');
    });

    test.each([
        ['gone', [], 'the buy orders moved, so this was decided again'],
        ['moved lower', [[80, 1000]], 'now sells at ~80'],
    ])('Now refuses when its buy order is %s before Confirm', async (_case, bids, why) => {
        await start();
        await choose('now');
        world.lastBooks = { itemHrid: CHEESE, orderBooks: [{ asks: rows([[100, 50]]), bids: rows(bids) }] };
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain(why);
    });

    test('Now refuses a form that no longer holds the price shown', async () => {
        await start();
        await choose('now');
        document.querySelector('[class*="MarketplacePanel_priceInputs"] input').value = '80';
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('price was 80 and is put back');
    });

    test('List below the vendor price posts nothing', async () => {
        game.details[CHEESE].sellPrice = 200;
        world.price = 100;
        await start([[100, 5]]);
        await choose('list');
        expect(headline()).toContain('pays less after tax than the vendor');
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('type a price in the form, or Skip');
    });

    test('List refuses a form auto-filled under the vendor price', async () => {
        game.details[CHEESE].sellPrice = 95;
        world.price = 96;
        await start([[100, 5]]);
        await choose('list');
        expect(headline()).toContain('List');
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('96 in the form pays less after tax than the vendor');
    });

    test('List on an enhanced item is held to the vendor price too', async () => {
        game.items = [stack(SWORD, 1, 3)];
        game.details[SWORD].sellPrice = 200;
        settings.market_bulkSellVendorCheck = true;
        store.data.set(KEY, record({ [`${SWORD}+3`]: chosen('list') }));
        world.price = 100;
        await start([[100, 5]]);
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('less after tax than the vendor');
    });

    /** Put the form's price control to sleep, as the game draws it: a display that a click turns into the field */
    const asleep = (text, exact) => {
        const row = document.querySelector('[class*="MarketplacePanel_priceInputs"]');
        row.innerHTML = `<div class="MarketplacePanel_priceDisplay__a">${text}</div>`;
        row.firstChild.addEventListener('click', () => {
            if (exact !== null) row.innerHTML = `<input value="${exact}">`;
        });
    };

    test.each([
        ['a sleeping exact figure sells', '100', null, ['list']],
        ['a shortened figure is woken and sells', '1.2M', 1_234_000, ['list']],
        ['a shortened figure that wakes under the vendor does not', '1.2M', 1_100_000, []],
        ['a shortened figure that never wakes does not', '1.2M', null, []],
    ])('List reads the sleeping price control: %s', async (_case, text, exact, expected) => {
        game.details[CHEESE].sellPrice = text === '100' ? 5 : 1_150_000;
        await start([[1_300_000, 5]]);
        await choose('list');
        asleep(text, exact);
        // A figure the strip has not shown goes onto it first, so a second press is what posts it
        if (text !== '100') {
            await press('main');
            expect(sold()).toEqual([]);
        }
        await press('main');
        expect(sold()).toEqual(expected);
    });

    test('List with no listing form to open (no slot free) skips, as today, and never sells to a buy order', async () => {
        rulesSayNow();
        world.noListButton = true;
        store.data.set(KEY, record({ [CHEESE]: chosen('list') }));
        await start();
        expect(world.opened).toEqual([]);
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('sell button not found');
    });

    test('a Favorite is held back whatever its choice', async () => {
        settings.market_bulkSellHoldFavorites = true;
        game.favorite.add(CHEESE);
        store.data.set(KEY, record({ [CHEESE]: chosen('now') }));
        await press('main');
        expect(world.opened).toEqual([]);
        expect(world.sales).toEqual([]);
    });
});

describe('the vendor route', () => {
    const vendorPays = (price) => {
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = price;
        document.body.insertAdjacentHTML(
            'beforeend',
            '<div class="Inventory_items__a"><div class="Item_itemContainer__a">' +
                '<svg><use href="/items.svg#cheese"></use></svg><div class="Item_item__a"></div></div></div>'
        );
        document.querySelector('[class*="Item_item__"]').addEventListener('click', () => {
            if (document.querySelector('[class*="Item_actionMenu"]')) return;
            const menu = document.createElement('div');
            menu.className = 'Item_actionMenu__a';
            menu.innerHTML = '<input value="100"><button>All</button>';
            document.body.appendChild(menu);
        });
    };

    test.each(['now', 'list'])('%s goes to the vendor when it pays more, and says so', async (choice) => {
        vendorPays(500);
        store.data.set(KEY, record({ [CHEESE]: chosen(choice) }));
        await start();
        expect(bulkSell.decision.vendor).toBe(true);
        expect(world.opened).toEqual([]);
        expect(detail()).toContain(`${choice === 'now' ? 'Now' : 'List'}: `);
        expect(detail()).toContain('so this sells to the vendor');
    });

    test('a choice stands on a tie with the vendor', async () => {
        vendorPays(86);
        store.data.set(KEY, record({ [CHEESE]: chosen('now') }));
        await start();
        expect(world.opened).toEqual(['now']);
    });
});

describe('a confirm on its way, and what cannot be changed', () => {
    test('the buttons are dead once Confirm is pressed, and nothing re-opens', async () => {
        await start();
        part('main').click();
        part('choice-now').click();
        await wait();
        expect(world.opened).toEqual(['list']);
        expect(store.writes).toBe(0);
        expect(sold()).toEqual(['list']);
    });

    test('while the other form is being opened, Confirm presses nothing', async () => {
        await start();
        part('choice-now').click();
        part('main').click();
        part('choice-list').click();
        await wait();
        expect(world.sales).toEqual([]);
        expect(world.opened).toEqual(['list', 'now']);
    });

    test('unreadable storage is Auto with a note, and is not written over', async () => {
        store.data.set(KEY, record({ [CHEESE]: chosen('now') }));
        store.unreadable = true;
        await start();
        expect(world.opened).toEqual(['list']);
        expect(detail()).toContain('Your saved choices could not be read, so this is Auto');
        part('choice-now').click();
        await wait();
        expect(store.writes).toBe(0);
    });

    test('a newer build’s record is Auto and kept as it is', async () => {
        const newer = { v: 2, items: { [CHEESE]: { choice: 'now', at: 5 } } };
        store.data.set(KEY, newer);
        await start();
        expect(world.opened).toEqual(['list']);
        await expect(
            bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'list' }])
        ).resolves.toMatchObject({ ok: false });
        expect(store.data.get(KEY)).toEqual(newer);
    });

    test('a failed save applies to the step and says it was not saved', async () => {
        await start();
        store.failWrites = true;
        await choose('now');
        expect(world.opened).toEqual(['list', 'now']);
        expect(detail()).toContain('could not be saved, so it applies to this step only');
    });
});

describe('choices made elsewhere, and other characters', () => {
    const elsewhere = async (value, by) => {
        store.data.set(KEY, value);
        if (by === 'tab') {
            for (const listener of store.remote) listener({ storeName: 'settings', keys: [KEY], origin: 'remote' });
        } else announceSyncPullApplied({ settings: [KEY] });
        await wait();
    };

    test.each(['tab', 'sync'])('a %s change mid-run leaves the step in hand and applies next time', async (by) => {
        game.items = [stack(CHEESE), stack(MILK)];
        await start();
        await elsewhere(record({ [CHEESE]: chosen('now'), [MILK]: chosen('now') }), by);
        expect(world.opened).toEqual(['list']);
        expect(pressed()).toBe('Auto');
        await press('skip');
        await book();
        expect(world.opened).toEqual(['list', 'now']);
    });

    test('another tab going back to Auto stops Now the next time', async () => {
        store.data.set(KEY, record({ [CHEESE]: chosen('now') }));
        await start();
        await elsewhere(record({ [CHEESE]: chosen(null, 2000) }), 'tab');
        await press('stop');
        await start();
        expect(world.opened).toEqual(['now', 'list']);
    });

    test('a character switch never carries a choice across', async () => {
        store.data.set(KEY, record({ [CHEESE]: chosen('now') }));
        await start();
        expect(world.opened).toEqual(['now']);
        document.body.querySelector('[class*="Modal_modalContainer"]').remove();
        bulkSell._stop('');
        await wait();
        game.id = 'bob';
        await start();
        expect(world.opened).toEqual(['now', 'list']);
        expect(pressed()).toBe('Auto');
        expect(store.data.has('bulkSellChoices_bob')).toBe(false);
    });

    test('Iron Cow, with Bulk Sell switched off: the page API refuses and writes nothing', async () => {
        settings.market_bulkSellAssistant = false;
        await expect(bulkSell.getSellChoices()).resolves.toBeNull();
        await expect(
            bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'now' }])
        ).resolves.toMatchObject({ ok: false, why: 'Bulk Sell is off' });
        expect(store.writes).toBe(0);
    });
});

describe('clearing every choice', () => {
    test('one line under the arrow, only with choices, and it asks first', async () => {
        await start();
        expect(part('clear')).toBeNull();
        await choose('now');
        await press('more');
        expect(part('clear').textContent).toContain('1 item has its own choice');
        part('clear').querySelector('button').click();
        expect(part('clear').textContent).toContain('back to Auto?');
        expect(store.data.get(KEY).items[CHEESE].choice).toBe('now');
        part('clear').querySelector('button').click();
        await wait();
        expect(part('clear')).toBeNull();
        expect(pressed()).toBe('Auto');
        expect(world.opened.at(-1)).toBe('list');
        expect(store.data.get(KEY)).toMatchObject({ items: {}, clearedAt: expect.any(Number) });
    });
});

describe('the page API', () => {
    test('sets and clears many in one write, and refuses the rest by name', async () => {
        store.data.set(KEY, record({ [MILK]: chosen('now') }));
        const entry = (itemHrid, enhancementLevel, choice) => ({ itemHrid, enhancementLevel, choice });
        const result = await bulkSell.setSellChoices('alice', [
            entry(CHEESE, 0, 'now'),
            entry(SWORD, 5, 'list'),
            entry(MILK, 0, 'auto'),
            entry('/items/nope', 0, 'now'),
            entry('/items/bound', 0, 'now'),
            entry(CHEESE, 21, 'now'),
            entry(CHEESE, 1.5, 'now'),
            entry(CHEESE, 2, 'sell'),
            entry(SWORD, 1, 'now'),
            entry(SWORD, 1, 'list'),
            null,
        ]);
        expect(result).toMatchObject({ ok: true, set: 2, cleared: 1 });
        expect(result.refused.map((r) => [r.itemHrid, r.why])).toEqual([
            ['/items/nope', 'unknown item'],
            ['/items/bound', 'the item is not tradable'],
            [CHEESE, 'the enhancement level must be a whole number from 0 to 20'],
            [CHEESE, 'the enhancement level must be a whole number from 0 to 20'],
            [CHEESE, 'the choice must be auto, list or now'],
            [undefined, 'unknown item'],
            [SWORD, 'listed twice with different choices'],
            [SWORD, 'listed twice with different choices'],
        ]);
        expect(store.writes).toBe(1);
        const read = await bulkSell.getSellChoices();
        expect(read.characterId).toBe('alice');
        const copy = read.choices;
        expect(copy).toEqual([
            { itemHrid: CHEESE, enhancementLevel: 0, choice: 'now' },
            { itemHrid: SWORD, enhancementLevel: 5, choice: 'list' },
        ]);
        copy[0].choice = 'list';
        expect((await bulkSell.getSellChoices()).choices[0].choice).toBe('now');
    });

    test('changes nothing but the record: the step in hand stays as decided', async () => {
        await start();
        await bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'now' }]);
        await wait();
        expect(world.opened).toEqual(['list']);
        expect(world.sales).toEqual([]);
    });

    test('a list that is not one, and an empty one, write nothing', async () => {
        await expect(bulkSell.setSellChoices('alice', 'now')).resolves.toMatchObject({ ok: false });
        await expect(bulkSell.setSellChoices('alice', [])).resolves.toMatchObject({ ok: true, set: 0, cleared: 0 });
        expect(store.writes).toBe(0);
    });
});

describe('the sync merge', () => {
    const both = (a, b) => {
        const one = mergeSellChoiceRecords(a, b);
        expect(mergeSellChoiceRecords(b, a)).toEqual(one);
        return one.items;
    };

    test('different items are both kept, at different levels too', () => {
        const items = both(record({ [CHEESE]: chosen('now') }), record({ [`${CHEESE}+5`]: chosen('list') }));
        expect(Object.keys(items)).toEqual([CHEESE, `${CHEESE}+5`]);
    });

    test('the later word wins, Auto included, so a stale Now does not come back', () => {
        const stale = record({ [CHEESE]: chosen('now', 1000) });
        const auto = record({ [CHEESE]: chosen(null, 2000) });
        expect(both(stale, auto)[CHEESE].choice).toBeNull();
        expect(both(auto, record({ [CHEESE]: chosen('list', 3000) }))[CHEESE].choice).toBe('list');
        expect(both(stale, record({ [CHEESE]: chosen(null, 1000) }))[CHEESE].choice).toBeNull();
    });

    test('Clear all beats what the other side made before it', () => {
        const cleared = record({}, { clearedAt: 5000 });
        const items = both(record({ [CHEESE]: chosen('now', 4000), [MILK]: chosen('now', 6000) }), cleared);
        expect(Object.keys(items)).toEqual([MILK]);
    });

    test('deletions are all kept, so a removed Now cannot return', () => {
        const many = {};
        for (let i = 0; i <= 1000; i++) many[`/items/x${i}`] = chosen(null, 1000 + i);
        const merged = mergeSellChoiceRecords(record(many), record({}));
        expect(Object.keys(merged.items)).toHaveLength(1001);
        const back = mergeSellChoiceRecords(merged, record({ '/items/x0': chosen('now', 500) }));
        expect(back.items['/items/x0']).toEqual(chosen(null, 1000));
    });

    test('garbage never replaces a record, and a newer one is kept', () => {
        const good = record({ [CHEESE]: chosen('now') });
        expect(mergeSellChoiceRecords(good, 'junk')).toBe(good);
        expect(mergeSellChoiceRecords('junk', good)).toBe(good);
        const newer = { v: 2, items: {} };
        expect(mergeSellChoiceRecords(newer, good)).toBe(newer);
        expect(mergeSellChoiceRecords(good, newer)).toBe(newer);
    });
});
