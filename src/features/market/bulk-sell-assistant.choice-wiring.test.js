/** @vitest-environment happy-dom
 *
 * Bulk Sell's choice through the real wiring: `initialize()`, the DOM observer and the order-book event, with a
 * store that answers late, and the ways a choice the player did not make could reach a sale.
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
    observers: new Map(),
    events: new Map(),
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
        get isCharacterSwitching() {
            return Boolean(game.switching);
        },
        on: (name, handler) => world.events.set(name, handler),
        off: (name) => world.events.delete(name),
        getItemDetails: () => null,
        getLastOrderBooks: () => (world.lastBooks ? { marketItemOrderBooks: world.lastBooks } : null),
        get characterItems() {
            return game.items;
        },
        isItemLocked: () => false,
        isItemFavorite: (hrid) => game.favorite.has(hrid),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, _class, handler) => {
            world.observers.set(name, handler);
            return () => world.observers.delete(name);
        },
        register: () => () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        tryGet: async (key) => {
            const answer = store.data.has(key)
                ? { found: true, value: structuredClone(store.data.get(key)) }
                : { found: false, value: null };
            // Held: it answers, with what was stored when it was asked, only when the test says so
            if (store.holdReads) await new Promise((release) => store.reads.push(release));
            return answer;
        },
        update: async (key, mutate, _store, options) => {
            if (store.delay) await new Promise((done) => setTimeout(done, store.delay));
            if (store.failWrites) return null;
            const commit = () => {
                const next = mutate(structuredClone(store.data.get(key)), store.data.has(key));
                if (next === undefined) return { written: false, value: store.data.get(key) };
                store.data.set(key, structuredClone(next));
                store.writes += 1;
                return { written: true, value: structuredClone(next) };
            };
            // Given up on, though it lands later
            if (store.late) {
                store.land = () => {
                    commit();
                    options?.onLanded?.();
                };
                return null;
            }
            return commit();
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

world.current = () => bulkSell.current;
world.onModal = (modal) => world.observers.get('BulkSellAssistant')?.(modal);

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

/** The game's order book for the step in hand, as its event delivers it */
async function book(asks = [[100, 50]], bids = [[90, 1000]]) {
    const orderBooks = [];
    orderBooks[bulkSell.current.enhancementLevel] = { asks: rows(asks), bids: rows(bids) };
    world.events.get('market_item_order_books_updated')({
        marketItemOrderBooks: { itemHrid: bulkSell.current.itemHrid, orderBooks },
    });
    await wait();
}

/** Bulk Sell from the strip to the first item's order book */
async function start(asks, bids) {
    await press('main');
    await book(asks, bids);
}

/** Change one of the step's order book figures without a new step */
const sold = () => world.sales.map((sale) => sale.route);

beforeEach(async () => {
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
    Object.assign(store, { delay: 0, late: false, land: null, holdReads: false, reads: [] });
    game.switching = false;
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
    await bulkSell.initialize();
    bulkSell._buildPanel();
});

afterEach(async () => {
    bulkSell.disable();
    document.body.textContent = '';
    sellChoices.stop();
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
});

const rulesSayNow = () => {
    settings.market_bulkSellMinListingValue = 1_000_000;
};
const form = () => document.querySelector('[class*="Modal_modalContainer"]');
const priceInput = () => form().querySelector('[class*="MarketplacePanel_priceInputs"] input');
const saved = (choice) => store.data.set(KEY, record({ [CHEESE]: chosen(choice) }));
/** The record as another tab left it, and word of the write */
const fromAnotherTab = (value) => {
    store.data.set(KEY, value);
    for (const listener of store.remote) listener({ storeName: 'settings', keys: [KEY], origin: 'remote' });
};
/** The strip's Clear and its "Yes, clear", pressed without waiting */
const clearNow = () => {
    part('clear').querySelector('button').click();
    part('clear').querySelector('button').click();
};

describe('through initialize, the DOM observer and the order-book event', () => {
    test('Now is pressed once and sells once', async () => {
        await start();
        await choose('now');
        await press('main');
        expect(sold()).toEqual(['now']);
    });

    test('a change from another tab redraws the strip with no press', async () => {
        bulkSell.statusExpanded = true;
        await start();
        expect(part('clear')).toBeNull();
        fromAnotherTab(record({ [MILK]: chosen('now'), [SWORD]: chosen('list') }));
        await wait();
        expect(part('clear').textContent).toContain('2 items have their own choice');
    });
});

describe('Clear reaches the step whatever it is doing', () => {
    test('pressed while the Now form is being opened, Confirm does not sell now', async () => {
        bulkSell.statusExpanded = true;
        saved('list');
        await start();
        part('choice-now').click();
        await vi.advanceTimersByTimeAsync(0);
        clearNow();
        await wait(1700);
        expect(pressed()).toBe('Auto');
        await press('main');
        expect(sold()).toEqual(['list']);
    });

    test('pressed while the vendor menu is on its way, Confirm does not sell to the vendor', async () => {
        bulkSell.statusExpanded = true;
        settings.market_bulkSellVendorCheck = true;
        // Now nets 48 and goes to the vendor at 70; Auto lists, which nets 96
        game.details[CHEESE].sellPrice = 70;
        const inventory = document.createElement('div');
        inventory.innerHTML =
            '<div class="Inventory_items__a"><div class="Item_itemContainer__a">' +
            '<div class="Item_item__a"><svg><use href="/items.svg#cheese"></use></svg></div></div></div>';
        document.body.appendChild(inventory);
        const sales = [];
        inventory.querySelector('.Item_item__a').addEventListener('click', () => {
            const menu = document.createElement('div');
            menu.className = 'Item_actionMenu__a';
            menu.innerHTML =
                '<svg><use href="/items.svg#cheese"></use></svg><input value="100"><button>All</button>' +
                '<button class="Button_sell__a">Confirm Sell For 7000 Coins</button>';
            menu.querySelector('.Button_sell__a').addEventListener('click', () => sales.push('vendor'));
            document.body.appendChild(menu);
        });
        saved('list');
        await start([[100, 50]], [[50, 1000]]);
        part('choice-now').click();
        await vi.advanceTimersByTimeAsync(700);
        expect(bulkSell._vendorMenuPending).toBe(true);
        clearNow();
        await wait(3000);
        await press('main');
        expect(sales).toEqual([]);
        expect(sold()).toEqual(['list']);
    });

    test('a Clear given up on that lands later takes its failure line back', async () => {
        bulkSell.statusExpanded = true;
        saved('now');
        await start();
        store.late = true;
        clearNow();
        await wait();
        expect(part('clear-failed')).not.toBeNull();
        store.land();
        await wait();
        expect(part('clear-failed')).toBeNull();
    });

    test('a write that is still in flight does not let the next entry read the old choice', async () => {
        bulkSell.statusExpanded = true;
        game.items = [stack(CHEESE), stack(MILK)];
        store.data.set(KEY, record({ [CHEESE]: chosen('now'), [MILK]: chosen('now') }));
        await start();
        store.delay = 60_000;
        clearNow();
        await wait();
        await press('skip');
        await book();
        expect(pressed()).toBe('Auto');
        expect(world.opened.at(-1)).toBe('list');
    });

    test('a Clear that fails says so on its own line when no step waits for Confirm', async () => {
        bulkSell.statusExpanded = true;
        saved('now');
        await start();
        await press('main');
        store.failWrites = true;
        clearNow();
        await wait();
        expect(part('clear-failed').textContent).toContain('nothing was cleared');
    });
});

describe('a press that is not saved yet stays with its entry', () => {
    test.each([
        ['fails', () => (store.failWrites = true)],
        ['is slower than the reopened book', () => (store.delay = 60_000)],
    ])('Auto whose save %s is still Auto after Retry', async (_case, arrange) => {
        saved('now');
        await start();
        arrange();
        await choose('auto');
        await press('retry');
        await book();
        expect(pressed()).toBe('Auto');
        await press('main');
        expect(sold()).toEqual(['list']);
    });

    test('a save given up on that lands later is read again', async () => {
        await start();
        store.late = true;
        await choose('now');
        expect(detail()).toContain('this step only');
        store.land();
        await wait();
        expect(sellChoices.lookup(CHEESE, 0)).toBe('now');
        expect(detail()).not.toContain('this step only');
    });
});

describe('reads and writes out of order', () => {
    test('a Now cleared in another tab is not held because an earlier read answered first', async () => {
        saved('now');
        game.items = [stack(MILK, 200), stack(CHEESE)];
        await start();
        store.holdReads = true;
        fromAnotherTab(record({ [CHEESE]: chosen('now') }));
        fromAnotherTab(record({ [CHEESE]: chosen(null, 2000) }));
        store.holdReads = false;
        for (const release of store.reads) release();
        await wait();
        expect(sellChoices.lookup(CHEESE, 0)).toBeNull();
    });

    test('a read begun while a press was being written does not put the old choice back', async () => {
        saved('now');
        await start();
        store.delay = 100;
        part('choice-list').click();
        store.holdReads = true;
        fromAnotherTab(record({ [CHEESE]: chosen('now') }));
        store.holdReads = false;
        await wait();
        for (const release of store.reads) release();
        await wait();
        expect(sellChoices.lookup(CHEESE, 0)).toBe('list');
    });

    test('a page back from the browser cache reads the choices again', async () => {
        saved('now');
        await start();
        store.data.set(KEY, record({ [CHEESE]: chosen(null, 2000) }));
        for (const listener of store.remote) listener({ storeName: null, keys: null, origin: 'resumed' });
        await wait();
        expect(sellChoices.lookup(CHEESE, 0)).toBeNull();
    });
});

describe('the page API names the character', () => {
    const one = [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'now' }];

    test('another character, or a switch under way, is refused', async () => {
        await expect(bulkSell.setSellChoices('bob', one)).resolves.toMatchObject({ ok: false });
        game.switching = true;
        await expect(bulkSell.setSellChoices('alice', one)).resolves.toMatchObject({
            ok: false,
            why: 'a character switch is in progress',
        });
        expect(store.writes).toBe(0);
    });

    test('a thousand autos neither wipe the choices set with them nor is counted', async () => {
        store.data.set(KEY, record({ [MILK]: chosen('list', 5) }));
        for (let i = 0; i <= 1000; i++) game.details[`/items/x${i}`] = { isTradable: true };
        const autos = Array.from({ length: 1001 }, (_, i) => ({
            itemHrid: `/items/x${i}`,
            enhancementLevel: 0,
            choice: 'auto',
        }));
        await expect(bulkSell.setSellChoices('alice', [...one, ...autos])).resolves.toMatchObject({
            ok: true,
            set: 1,
            cleared: 0,
        });
        expect(Object.keys(store.data.get(KEY).items)).toEqual([CHEESE, MILK]);
        expect(store.data.get(KEY).clearedAt).toBeUndefined();
    });

    test('any number of deletions leaves an unsynced older choice of another item alone', () => {
        const items = {};
        for (let i = 0; i <= 1000; i++) items[`/items/x${i}`] = chosen(null, 2000 + i);
        const merged = mergeSellChoiceRecords(record(items), record({}));
        expect(merged.clearedAt).toBeUndefined();
        const synced = mergeSellChoiceRecords(merged, record({ [CHEESE]: chosen('list', 1000) }));
        expect(synced.items[CHEESE]).toEqual(chosen('list', 1000));
    });
});

describe('a book with nothing to go by', () => {
    test('a new choice closes the form of the old one', async () => {
        await start();
        world.lastBooks = { itemHrid: CHEESE, orderBooks: [{ asks: [], bids: [] }] };
        await choose('now');
        expect(form()).toBeNull();
        expect(headline()).toContain('no orders');
    });
});

describe('Sell Now is pressed only at the strip’s price or one the player typed', () => {
    beforeEach(rulesSayNow);

    test('a form holding another price is refused', async () => {
        await start();
        expect(world.opened).toEqual(['now']);
        priceInput().value = '3';
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('price was 3 and is put back');
    });

    test('a typed price is the player’s', async () => {
        await start();
        priceInput().value = '3';
        priceInput().dispatchEvent(new Event('input', { bubbles: true }));
        await wait();
        await press('main');
        expect(sold()).toEqual(['now']);
    });

    test('but never below the usual-price floor', async () => {
        world.usual = { floor: 50, ceiling: 500, warning: null, usual: 90 };
        await start();
        priceInput().value = '3';
        priceInput().dispatchEvent(new Event('input', { bubbles: true }));
        await wait();
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('far below the usual price');
    });
});

describe('a stored value that cannot be used', () => {
    test('a malformed one is replaced by a confirmed Clear', async () => {
        bulkSell.statusExpanded = true;
        store.data.set(KEY, { nonsense: true });
        await start();
        expect(part('clear').textContent).toContain('cannot be read');
        clearNow();
        await wait();
        expect(store.data.get(KEY)).toMatchObject({ v: 1, items: {} });
        await choose('now');
        expect(store.data.get(KEY).items[CHEESE].choice).toBe('now');
    });

    test('a newer build’s is never offered for replacing', async () => {
        bulkSell.statusExpanded = true;
        store.data.set(KEY, { v: 2, items: {} });
        await start();
        expect(part('clear')).toBeNull();
    });
});

describe('the vendor menu, with its Sell For button', () => {
    test('Now to the vendor arms and confirms from one press', async () => {
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = 500;
        const inventory = document.createElement('div');
        inventory.innerHTML =
            '<div class="Inventory_items__a"><div class="Item_itemContainer__a">' +
            '<div class="Item_item__a"><svg><use href="/items.svg#cheese"></use></svg></div></div></div>';
        document.body.appendChild(inventory);
        const sales = [];
        inventory.querySelector('.Item_item__a').addEventListener('click', () => {
            if (document.querySelector('.Item_actionMenu__a')) return;
            const menu = document.createElement('div');
            menu.className = 'Item_actionMenu__a';
            menu.innerHTML =
                '<svg><use href="/items.svg#cheese"></use></svg><input value="100"><button>All</button>' +
                '<button class="Button_sell__a">Sell For 50000 Coins</button>';
            const sell = menu.querySelector('.Button_sell__a');
            sell.addEventListener('click', () => {
                if (!sell.textContent.startsWith('Confirm')) {
                    sell.textContent = 'Confirm Sell For 50000 Coins';
                    return;
                }
                sales.push('vendor');
                menu.remove();
            });
            document.body.appendChild(menu);
        });
        await start();
        await choose('now');
        expect(headline()).toContain('Vendor-sell');
        part('main').click();
        await wait(3000);
        expect(sales).toEqual(['vendor']);
    });
});

describe('nothing goes out at a price the strip did not show', () => {
    /** Put the price control to sleep on a shortened figure; a click wakes it on the exact one */
    const asleep = (text, exact) => {
        const row = form().querySelector('[class*="MarketplacePanel_priceInputs"]');
        row.innerHTML = `<div class="MarketplacePanel_priceDisplay__a">${text}</div>`;
        row.firstChild.addEventListener('click', () => (row.innerHTML = `<input value="${exact}">`));
    };

    test('a sleeping figure that fits by rounding is woken, shown, and posted on the next press', async () => {
        world.price = 1_235_000;
        await start([[1_235_000, 5]]);
        expect(headline()).toContain('@ 1.235M');
        asleep('1.23M', 1_230_000);
        await press('main');
        expect(sold()).toEqual([]);
        expect(headline()).toContain('@ 1.23M');
        await press('main');
        expect(world.sales).toMatchObject([{ price: '1230000' }]);
    });

    test('a control that never wakes has its short figure shown before it is posted', async () => {
        world.price = 4_032_000;
        await start([[4_032_000, 5]]);
        const row = form().querySelector('[class*="MarketplacePanel_priceInputs"]');
        row.innerHTML = '<div class="MarketplacePanel_priceDisplay__a">4.03M</div>';
        await press('main');
        expect(sold()).toEqual([]);
        expect(headline()).toContain('@ 4.03M');
        await wait(600);
        await press('main');
        expect(sold()).toEqual(['list']);
    });

    test('a form changed just before Confirm is shown first', async () => {
        world.price = 132_000;
        await start([[132_000, 5]]);
        priceInput().value = '125000';
        part('main').click();
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('@ 125.0K');
        // The other half of a double press comes before the new price can be read
        await wait(100);
        part('main').click();
        expect(world.sales).toEqual([]);
        await wait(600);
        await press('main');
        expect(world.sales).toMatchObject([{ price: '125000' }]);
    });

    test.each([
        [
            'chosen',
            async () => {
                await start([[120, 5]], orders);
                await choose('now');
            },
        ],
        [
            'picked by the rules',
            async () => {
                rulesSayNow();
                await start([[120, 5]], orders);
            },
        ],
    ])('a Sell Now %s whose orders now pay less holds one press', async (_case, begin) => {
        await begin();
        expect(headline()).toContain('@ ~80');
        world.lastBooks = { itemHrid: CHEESE, orderBooks: [{ asks: rows([[120, 5]]), bids: rows([[60, 1000]]) }] };
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('@ ~60');
        await press('main');
        expect(world.sales).toMatchObject([{ route: 'now', price: '60' }]);
    });

    const orders = [
        [100, 50],
        [60, 1000],
    ];

    test('the count is put back after the Sell Now price is committed', async () => {
        const rework = (event) => {
            if (event.key !== 'Enter' || !form()) return;
            form().querySelector('[class*="MarketplacePanel_quantityInputs"] input').value = '1';
        };
        document.addEventListener('keydown', rework, true);
        rulesSayNow();
        await start();
        document.removeEventListener('keydown', rework, true);
        expect(form().querySelector('[class*="MarketplacePanel_quantityInputs"] input').value).toBe('100');
    });

    test('a Tab through the price field does not make the price the player’s', async () => {
        world.price = 150;
        saved('list');
        await start([], []);
        priceInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('nobody is selling this');
    });

    test('a typed Sell Now price is shown on the strip', async () => {
        rulesSayNow();
        await start();
        priceInput().value = '95';
        priceInput().dispatchEvent(new Event('input', { bubbles: true }));
        await wait();
        expect(headline()).toContain('@ 95');
        expect(headline()).not.toContain('~');
    });

    test.each([
        ['at another level', 3, false],
        ['of the other kind during a Now step', 0, true],
    ])('a listing form %s is not marked as the step’s', async (_case, level, now) => {
        if (now) rulesSayNow();
        await start();
        form().remove();
        const modal = document.createElement('div');
        modal.className = 'Modal_modalContainer__a';
        modal.innerHTML =
            '<div class="MarketplacePanel_header__a">Sell Listing</div><svg><use href="/items.svg#cheese"></use></svg>' +
            (level ? `<div><div>Enhancement Level</div><div><input value="${level}"></div></div>` : '') +
            '<div class="MarketplacePanel_quantityInputs__a"><input value="0"></div>';
        document.body.appendChild(modal);
        world.observers.get('BulkSellAssistant')(modal);
        await wait();
        expect(modal.dataset.mwiBulkSell).toBeUndefined();
    });
});
