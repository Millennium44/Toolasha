/** @vitest-environment happy-dom
 *
 * Bulk Sell with every listing slot taken: the real reason on the strip, and no walk through stock that would need one.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const SWORD = '/items/sword';
const CHIP = 'mwi-bulk-sell-chip';

const settings = vi.hoisted(() => ({}));
const game = vi.hoisted(() => ({
    id: 'alice',
    items: [],
    details: {},
    favorite: new Set(),
    locked: new Set(),
    listings: [],
    sent: [],
}));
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
        getMarketListings: () => [...game.listings],
        get characterData() {
            return { characterInfo: { marketListingCap: game.cap } };
        },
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
        isItemLocked: (hrid) => game.locked.has(hrid),
        isItemFavorite: (hrid) => game.favorite.has(hrid),
    },
}));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => game.connected } }));
vi.mock('../../utils/server-notices.js', () => ({
    SALE_REFUSAL_KEYS: [],
    onServerNotice: (handler) => {
        game.notices.add(handler);
        return () => game.notices.delete(handler);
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
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: (hrid) => world.prices[hrid] ?? null } }));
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
    reservedElsewhere: () => world.kept ?? 0,
    reservationDetail: () => ({ total: 0, byOwner: [] }),
}));
vi.mock('../../utils/market-values.js', async (importOriginal) => ({
    ...(await importOriginal()),
    clampToBand: (price) => (price > 0 ? Math.min(Math.max(price, world.band.min), world.band.max) : null),
    usualPriceBounds: () => world.usual,
    listingPastLowAsk: () => world.past ?? null,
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
    /** A sell form shaped like the game's, for the item the step in hand is on, its price filled in as auto-fill does */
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
            `<div class="MarketplacePanel_priceInputs__a"><input value="${world.price ?? bulkSell.decision?.price ?? ''}"></div>` +
            '<button class="Modal_closeButton__a">x</button>' +
            '<button class="confirm">Post Sell Order</button>';
        modal.querySelector('.Modal_closeButton__a').addEventListener('click', () => modal.remove());
        modal.querySelector('.confirm').addEventListener('click', () => {
            world.sales.push({
                route: header === 'Sell Now' ? 'now' : 'list',
                itemHrid,
                enhancementLevel,
                price: modal.querySelector('.MarketplacePanel_priceInputs__a input')?.value,
                amount: modal.querySelector('.MarketplacePanel_quantityInputs__a input')?.value,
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

const part = (name) => document.querySelector(`.${CHIP}-${name}`);
const headline = () => part('status').textContent;
const wait = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);

/** Press a strip button and let what it starts settle */
async function press(name) {
    part(name).click();
    await wait();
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
    game.items = [stack(CHEESE, 60)];
    game.listings = [mine()];
    game.sent = [];
    game.connected = true;
    game.notices = new Set();
    game.notice = (notice) => [...game.notices].forEach((handler) => handler(notice));
    game.handlers = {
        handleGoToMarketplace: () => {},
        handleCancelMarketListing: (id) => game.sent.push(['cancel', id]),
        handleClaimMarketListing: (id) => game.sent.push(['claim', id]),
    };
    const root = document.createElement('div');
    root.id = 'root';
    root._reactRootContainer = { current: { child: { stateNode: game.handlers } } };
    document.body.appendChild(root);
    game.details = {
        [CHEESE]: { name: 'Cheese', isTradable: true, sellPrice: 5 },
        [MILK]: { name: 'Milk', isTradable: true, sellPrice: 5 },
        [SWORD]: { name: 'Sword', isTradable: true, sellPrice: 5 },
        '/items/bound': { name: 'Bound', isTradable: false },
    };
    game.favorite = new Set();
    game.locked = new Set();
    world.past = null;
    world.prices = {};
    game.cap = 3;
    world.kept = 0;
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
        price: null,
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

const { buildCancelledListing, buildListingsUpdated, buildPlacedListing } =
    await import('../../__fixtures__/wire/market.js');
const { mergeMarketListings } = await import('../../utils/market-listings.js');

/** One of the player's own cheese listings; the user's own case by default */
const mine = (overrides = {}) => buildPlacedListing({ id: 1, orderQuantity: 55, price: 132000, ...overrides });
const canceled = (overrides = {}) => buildCancelledListing({ id: 1, orderQuantity: 55, price: 132000, ...overrides });

/** A listings message as data-manager passes it on: the kept list first, then the event with the game's rows */
async function listings(...endRows) {
    const message = buildListingsUpdated(endRows);
    game.listings = mergeMarketListings(game.listings, message.endMarketListings);
    world.events.get('market_listings_updated')?.({ ...message, myMarketListings: game.listings });
    await wait(50);
}

const setBag = (count, level = 0) => (game.items = count > 0 ? [stack(CHEESE, count, level)] : []);

/** The game's book for the item, `[price, quantity, listingId]` a row, kept as the last one sent */
function sendBook(asks, bids = [[90000, 1000]], level = bulkSell.current.enhancementLevel) {
    const side = (list, from) =>
        list.map(([price, quantity, listingId], index) => ({ price, quantity, listingId: listingId ?? from + index }));
    const orderBooks = [];
    orderBooks[level] = { asks: side(asks, 5000), bids: side(bids, 7000) };
    world.lastBooks = { itemHrid: bulkSell.current.itemHrid, orderBooks };
    world.events.get('market_item_order_books_updated')({ marketItemOrderBooks: world.lastBooks });
}

const UNDERCUT = [
    [129000, 20],
    [132000, 55, 1],
];

/** From the strip to the offer, or to the form when nothing is offered. The dead time is over */
async function open(asks = UNDERCUT, bids) {
    await press('main');
    sendBook(asks, bids);
    await wait();
}

const label = () => {
    const main = part('main');
    return [...main.children].find((span) => span.style.visibility === 'visible')?.dataset.label ?? main.textContent;
};
const detail = () => part('detail').textContent;
const strip = () => `${headline()} ${detail()}`;
const OFFER = 'Cancel old 55 @ 132,000';

const other = (id, more = {}) => mine({ id, itemHrid: '/items/sugar', ...more });
const LOG = '/items/log';
const EGG = '/items/egg';

/** Cheese to list, then milk, a log and an egg, with cached prices in that order of worth */
function stock() {
    game.items = [stack(CHEESE, 60), stack(MILK, 50), stack(LOG, 40), stack(EGG, 30)];
    for (const [hrid, name] of [
        [LOG, 'Log'],
        [EGG, 'Egg'],
    ]) {
        game.details[hrid] = { name, isTradable: true, sellPrice: 5 };
    }
    world.prices = {
        [CHEESE]: { ask: 1000, bid: 900 },
        [MILK]: { ask: 900, bid: 800 },
        [LOG]: { ask: 800, bid: 700 },
        [EGG]: { ask: 700, bid: 600 },
    };
}

describe('with every listing slot taken', () => {
    beforeEach(() => {
        game.listings = [
            other(11),
            other(12, { isSell: false }),
            // Sold out and not collected: it still holds its slot
            other(13, { status: '/market_listing_status/filled', filledQuantity: 55, unclaimedCoinCount: 5 }),
        ];
    });

    test('says so at once instead of looking for a sell button the game does not draw', async () => {
        world.noListButton = true;
        await open([[1000, 5]], [[900, 5]]);
        expect(headline()).toContain('Skipped Cheese (your listing slots are full, 3 of 3)');
        expect(strip()).not.toContain('sell button not found');
        expect(world.opened).toEqual([]);
        expect(detail()).toContain('Collect or cancel a listing in My Listings, then ↻ to list this one.');
    });

    test('lists the item after a slot was freed and ↻ pressed', async () => {
        await open([[1000, 5]], [[900, 5]]);
        game.listings = game.listings.slice(1);
        await press('retry');
        sendBook([[1000, 5]], [[900, 5]]);
        await wait();
        expect(headline()).toContain('List 60× Cheese');
        await press('main');
        expect(world.sales).toHaveLength(1);
    });

    test('ends the run on Next when nothing else can be sold without one', async () => {
        stock();
        await open([[1000, 5]], [[900, 5]]);
        expect(detail()).toContain('Nothing else in this run is sure to sell without a slot, so Next ends it.');
        await press('main');
        expect(world.navigations).toBe(1);
        expect(headline()).toContain('Done — 0 of 4 stacks handled, 4 skipped');
        expect(detail()).toContain('4 stacks were not listed: your listing slots are full');
    });

    test.each([
        [
            'the player’s own Now',
            () => bulkSell.setSellChoices('alice', [{ itemHrid: LOG, enhancementLevel: 0, choice: 'now' }]),
        ],
        ['the least-worth rule', () => (settings.market_bulkSellMinListingValue = 40 * 800 + 1)],
        ['a slot its own old listing can free', () => game.listings.splice(0, 1, mine({ id: 11, itemHrid: LOG }))],
        ['a price nobody has cached', () => delete world.prices[LOG]],
        [
            'a better offer from the vendor',
            () => {
                settings.market_bulkSellVendorCheck = true;
                game.details[LOG].sellPrice = 800;
            },
        ],
    ])('Next goes to a stack that sells by %s, past those that cannot', async (_why, arrange) => {
        stock();
        await sellChoices.load();
        await arrange();
        await open([[1000, 5]], [[900, 5]]);
        expect(headline()).toContain('Skipped Cheese (your listing slots are full');
        expect(detail()).toContain('Next goes to a stack that may sell without a slot');
        await press('main');
        expect(world.navigations).toBe(2);
        expect(headline()).toContain('Checking Log');
    });

    test('still sells now', async () => {
        settings.market_bulkSellMinListingValue = 1e12;
        await open([[1000, 5]], [[900, 500]]);
        expect(headline()).toContain('Insta-sell 60× Cheese');
        await press('main');
        expect(world.sales).toHaveLength(1);
    });

    test('names the slots when a missing Sell button would have turned a sale into a listing', async () => {
        settings.market_bulkSellMinListingValue = 1e12;
        world.noSellButton = true;
        await open([[1000, 5]], [[900, 500]]);
        expect(headline()).toContain('your listing slots are full');
        expect(world.opened).toEqual([]);
    });

    test('offers to cancel this item’s own undercut listing, which frees one', async () => {
        game.listings[0] = mine();
        await open();
        expect(label()).toBe(OFFER);
        part('main').click();
        setBag(115);
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 115× Cheese');
    });

    test('and that offer left says the slots are full', async () => {
        game.listings[0] = mine();
        await open();
        await press('leave');
        expect(headline()).toContain('your listing slots are full');
        expect(game.sent).toEqual([]);
    });
});

describe('the slots are not called full', () => {
    test.each([
        ['with one free', () => (game.cap = 4)],
        ['when the character’s limit is not known', () => (game.cap = undefined)],
    ])('%s', async (_what, arrange) => {
        game.listings = [other(11), other(12), other(13)];
        arrange();
        await open([[1000, 5]], [[900, 5]]);
        expect(headline()).toContain('List 60× Cheese');
    });

    test('when the button is missing for another reason', async () => {
        game.listings = [];
        world.noListButton = true;
        await open([[1000, 5]], [[900, 5]]);
        expect(headline()).toContain('sell button not found');
    });
});
