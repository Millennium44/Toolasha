/** @vitest-environment happy-dom
 *
 * The price Bulk Sell's strip names for a listing, and weighs in its rules, is the price the form will hold under the
 * player's price settings. The step under the lowest offer is the real one.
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
    band: { min: 0, max: Infinity },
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
        getMarketListings: () => [],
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
vi.mock('../../utils/market-values.js', async (importOriginal) => ({
    ...(await importOriginal()),
    clampToBand: (price) => (price > 0 ? Math.min(Math.max(price, world.band.min), world.band.max) : null),
    usualPriceBounds: () => world.usual,
    listingPastLowAsk: () => null,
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
const { default: sellChoices } = await import('./bulk-sell-choices.js');

world.current = () => bulkSell.current;
world.onModal = (modal) => world.observers.get('BulkSellAssistant')?.(modal);

const stack = (itemHrid, count = 100, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: '/item_locations/inventory',
});
const rows = (list) => list.map(([price, quantity]) => ({ price, quantity }));

const part = (name) => document.querySelector(`.${CHIP}-${name}`);
const headline = () => part('status').textContent;
const wait = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);

/** Press a strip button and let what it starts settle */
async function press(name) {
    part(name).click();
    await wait();
}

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
        band: { min: 0, max: Infinity },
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

const { nextPriceDown } = await import('../../utils/market-values.js');

/** "Sell: Patient −1" with price auto-fill on and following the dropdown */
const patientMinusOne = () => {
    settings.fillMarketOrderPrice = true;
    settings.market_autoFillSellStrategy = 'follow';
    settings.profitCalc_pricingMode = 'optimistic';
    settings.profitCalc_patientTickSell = true;
};

/** Start a step whose game-filled form holds `held` */
const listed = async (ask, bid, held) => {
    world.price = held;
    await start([[ask, 50]], [[bid, 1000]]);
};

describe('the listing price the strip names', () => {
    test('is one step under the offer for Patient −1', async () => {
        patientMinusOne();
        await listed(132_500, 120_000, 132_000);
        expect(headline()).toContain('@ 132.0K');
        expect(bulkSell.decision.price).toBe(132_000);
        expect(bulkSell.decision.exact).toBeUndefined();
    });

    test.each([
        ['match', { fillMarketOrderPrice: true, market_autoFillSellStrategy: 'match' }],
        ['fill switched off', { fillMarketOrderPrice: false, market_autoFillSellStrategy: 'undercut' }],
        [
            'follow on Patient',
            {
                fillMarketOrderPrice: true,
                market_autoFillSellStrategy: 'follow',
                profitCalc_pricingMode: 'optimistic',
            },
        ],
    ])('is the offer itself with %s', async (_case, chosenSettings) => {
        Object.assign(settings, chosenSettings);
        await listed(132_500, 120_000, 132_500);
        expect(headline()).toContain('@ 132.5K');
    });

    test('is stepped for the undercut strategy', async () => {
        Object.assign(settings, { fillMarketOrderPrice: true, market_autoFillSellStrategy: 'undercut' });
        await listed(132_500, 120_000, 132_000);
        expect(headline()).toContain('@ 132.0K');
    });

    test('is stepped while the ranges are off too, and written exactly', async () => {
        patientMinusOne();
        world.usual = { floor: 1000, ceiling: 1_000_000, warning: null, usual: 132_000 };
        await listed(132_500, 120_000, 132_000);
        expect(headline()).toContain('@ 132.0K');
        expect(bulkSell.decision.exact).toBe(true);
    });

    test('stays inside the tradable range', async () => {
        patientMinusOne();
        world.band = { min: 132_500, max: 200_000 };
        await listed(132_500, 120_000, 132_500);
        expect(headline()).toContain('@ 132.5K');
        expect(bulkSell.decision.price).toBe(132_500);
    });

    test('stays at the offer when one tick under it is the best buy offer', async () => {
        patientMinusOne();
        await listed(132_500, 132_000, 132_500);
        expect(bulkSell.decision.price).toBe(132_500);
        expect(headline()).toContain('@ 132.5K');
    });

    test('is not rounded into the offer it steps under', async () => {
        patientMinusOne();
        const ask = 1_235_000;
        const step = nextPriceDown(ask, 0);
        await listed(ask, 1_000_000, step);
        expect(step).toBe(1_230_000);
        expect(headline()).toContain('@ 1.23M');
    });

    test('follows the form when it ends up holding another', async () => {
        patientMinusOne();
        await listed(132_500, 120_000, 132_000);
        document.querySelector('[class*="MarketplacePanel_priceInputs"] input').value = '140000';
        await wait();
        expect(headline()).toContain('@ 140.0K');
    });
});

describe('the rules and the vendor use that price', () => {
    test('the stack value is the stepped one', async () => {
        patientMinusOne();
        // 100 × 132,500 reaches the minimum, 100 × 132,000 does not
        settings.market_bulkSellMinListingValue = 13_250_000;
        await listed(132_500, 120_000, 132_000);
        expect(world.opened).toEqual(['now']);
    });

    test('the premium of waiting is the stepped one', async () => {
        patientMinusOne();
        // Per unit after 4% tax: 127,200 at the offer, 126,720 one step under, 115,200 at the buy offer
        settings.market_bulkSellMinPatientPremium = 1_200_000;
        await listed(132_500, 120_000, 132_000);
        expect(world.opened).toEqual(['now']);
    });

    test('a vendor between the two after tax takes the step', async () => {
        patientMinusOne();
        settings.market_bulkSellVendorCheck = true;
        // Between what a listing nets after tax one step under (126,720) and at the offer (127,200)
        game.details[CHEESE].sellPrice = 127_000;
        const inventory = document.createElement('div');
        inventory.innerHTML =
            '<div class="Inventory_items__a"><div class="Item_itemContainer__a">' +
            '<div class="Item_item__a"><svg><use href="/items.svg#cheese"></use></svg></div></div></div>';
        document.body.appendChild(inventory);
        inventory.querySelector('.Item_item__a').addEventListener('click', () => {
            const menu = document.createElement('div');
            menu.className = 'Item_actionMenu__a';
            menu.innerHTML = '<input value="100"><button>All</button>';
            document.body.appendChild(menu);
        });
        await listed(132_500, 120_000, 132_000);
        expect(bulkSell.decision.vendor).toBe(true);
    });
});
