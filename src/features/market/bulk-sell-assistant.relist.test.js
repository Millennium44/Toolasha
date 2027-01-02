/** @vitest-environment happy-dom
 *
 * Bulk Sell on an item the player already has listed, once another seller has gone under that listing. Every press goes
 * through the strip's own buttons and every answer through the game's own messages.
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
        get isCharacterSwitching() {
            return Boolean(game.switching);
        },
        on: (name, handler) => world.events.set(name, handler),
        off: (name) => world.events.delete(name),
        getItemDetails: () => null,
        getLastOrderBooks: () => (world.lastBooks ? { marketItemOrderBooks: world.lastBooks } : null),
        getLastOrderBooksAt: () => world.lastBooksAt ?? 0,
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

const { nextPriceDown } = await import('../../utils/market-values.js');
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

/** Whether the detail line is on screen with the strip folded, as it starts */
const detailShown = () => !bulkSell.statusExpanded && part('detail').style.display !== 'none';
const label = () => {
    const main = part('main');
    return [...main.children].find((span) => span.style.visibility === 'visible')?.dataset.label ?? main.textContent;
};
const detail = () => part('detail').textContent;
const strip = () => `${headline()} ${detail()}`;
const form = () => document.querySelector('.Modal_modalContainer__a');
const amount = () => form()?.querySelector('[class*="quantityInputs"] input').value;
const OFFER = 'Cancel old 55 @ 132,000';

/** Press Cancel and let the game take it: the units land in the bag, then the row says so */
async function cancelOld(bag, row = canceled()) {
    part('main').click();
    setBag(bag);
    await listings(row);
}

describe('an older listing someone has gone under', () => {
    test('what it is posted with says what a caller’s hold leaves out', async () => {
        bulkSell.addHoldProvider('caller', () => [{ key: CHEESE, units: 1 }]);
        await open();
        await cancelOld(115);
        await wait(2000);
        expect(headline()).toContain('114 to post · 1 held');
        expect(detail()).toContain('1 held for another claim.');
    });

    test('is canceled on one press, checked on the next, and posted with the new units on the third', async () => {
        await open();
        expect(label()).toBe(OFFER);
        expect(detail()).toContain('Someone sells at 129,000, under your 55 @ 132,000.');
        expect(detailShown()).toBe(true);
        expect(form()).toBeNull();
        expect(game.sent).toEqual([]);

        part('main').click();
        expect(game.sent).toEqual([['cancel', 1]]);
        setBag(115);
        await listings(canceled());
        await wait(2000);
        expect(form()).toBeNull();
        expect(label()).toBe('▶ Check price');
        expect(strip()).toContain('115 to post');
        expect(detail()).toContain('55 from the old listing are in your inventory.');

        await press('main');
        expect(world.navigations).toBe(2);
        sendBook([[128000, 5]]);
        await wait();
        expect(headline()).toContain('List 115× Cheese @ 128.0K');
        expect(amount()).toBe('115');

        await press('main');
        expect(world.sales).toHaveLength(1);
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test('goes straight to the form when a newer book came with the cancel', async () => {
        await open();
        await cancelOld(115);
        sendBook([[127000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 115× Cheese @ 127.0K');
        expect(world.navigations).toBe(1);
    });

    test('is collected with a press of its own when the units wait in My Listings', async () => {
        await open();
        await cancelOld(60, canceled({ unclaimedItemCount: 55 }));
        await wait();
        expect(label()).toBe('Collect 55');
        expect(detailShown()).toBe(true);
        expect(game.sent).toEqual([['cancel', 1]]);

        part('main').click();
        expect(game.sent).toEqual([
            ['cancel', 1],
            ['claim', 1],
        ]);
        setBag(115);
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 115× Cheese @ 129.0K');
    });

    test('is not posted by a press made just as the form opens', async () => {
        await open();
        await press('main');
        setBag(115);
        await listings(canceled());
        sendBook([[129000, 5]]);
        for (let tick = 0; tick < 50 && !form(); tick++) await wait(20);
        // Its amount is filled in by now, so nothing else holds this press back
        await wait(300);
        expect(amount()).toBe('115');
        bulkSell._onMainClick();
        // The sale of an accepted press goes out a moment after it
        await wait(50);
        expect(world.sales).toEqual([]);
        await wait();
        await press('main');
        expect(world.sales).toHaveLength(1);
    });

    test('takes its price from the present book, not from before the cancel', async () => {
        await open();
        await cancelOld(115);
        await wait(2000);
        expect(strip()).not.toContain('129,000');
        await press('main');
        sendBook([[101000, 5]]);
        await wait();
        expect(headline()).toContain('@ 101.0K');
    });

    test('is priced again when the market moves while the form is open', async () => {
        await open();
        await cancelOld(115);
        sendBook([[129000, 5]]);
        await wait(2000);
        sendBook([[126000, 5]]);
        await wait();
        expect(headline()).toContain('List 115× Cheese @ 126.0K');
        await press('main');
        expect(world.sales[0].price).toBe('126000');
        expect(world.sales).toHaveLength(1);
    });

    test('at another level is not this item’s, and the right level is', async () => {
        setBag(3, 5);
        game.listings = [mine({ orderQuantity: 2 }), mine({ id: 2, orderQuantity: 2, enhancementLevel: 5 })];
        await open([
            [129000, 1],
            [132000, 2, 2],
        ]);
        expect(label()).toBe('Cancel old 2 @ 132,000');
        expect(headline()).toContain('Cheese +5: your older listing');
        part('main').click();
        expect(game.sent).toEqual([['cancel', 2]]);
    });
});

describe('no cancel is offered', () => {
    const nothing = async () => {
        expect(headline()).toContain('List 60× Cheese');
        await press('main');
        expect(world.sales).toHaveLength(1);
        expect(game.sent).toEqual([]);
    };

    test('for a tie', async () => {
        await open([
            [132000, 9],
            [132000, 55, 1],
        ]);
        await nothing();
    });

    test('for a row that does not say whose it is', async () => {
        await press('main');
        await book([[129000, 5]]);
        await nothing();
    });

    test('when the game’s cancel cannot be reached', async () => {
        delete game.handlers.handleCancelMarketListing;
        await open();
        await nothing();
    });

    test('for a buy listing, an ended one or one already sold out', async () => {
        game.listings = [
            mine({ isSell: false }),
            mine({ id: 2, status: '/market_listing_status/filled', filledQuantity: 55, unclaimedCoinCount: 9 }),
            mine({ id: 3, filledQuantity: 55 }),
        ];
        await open([[129000, 5]]);
        await nothing();
    });

    test('when a rule sells now', async () => {
        settings.market_bulkSellMinListingValue = 1e12;
        await open();
        expect(headline()).toContain('Insta-sell 60× Cheese');
        expect(game.sent).toEqual([]);
    });

    test('when the vendor pays more', async () => {
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = 500000;
        await open();
        expect(label()).not.toContain('Cancel old');
        expect(game.sent).toEqual([]);
    });
});

describe('a price beside one’s own listing', () => {
    beforeEach(() => {
        settings.fillMarketOrderPrice = true;
        settings.market_autoFillSellStrategy = 'follow';
        settings.profitCalc_pricingMode = 'optimistic';
        settings.profitCalc_patientTickSell = true;
    });

    test('is the same price when it is alone at the lowest offer', async () => {
        await open([[132000, 55, 1]]);
        expect(label()).toBe(OFFER);
        await press('leave');
        expect(headline()).toContain('@ 132.0K');
    });

    test('is the same price when another seller ties it', async () => {
        await open([
            [132000, 9],
            [132000, 55, 1],
        ]);
        expect(headline()).toContain('@ 132.0K');
    });

    test('is the same price when a far lower offer is skipped to reach it', async () => {
        world.past = { price: 131500, beside: { price: 132000 }, floor: 100000, warning: 'skipped a far lower offer' };
        await open([
            [100, 1],
            [132000, 55, 1],
        ]);
        expect(label()).toBe(OFFER);
        await press('leave');
        expect(headline()).toContain('@ 132.0K');
        expect(game.sent).toEqual([]);
    });

    test('is one step under when only others stand there', async () => {
        game.listings = [];
        await open([[132000, 9]]);
        expect(headline()).toContain(`@ ${nextPriceDown(132000, 0) / 1000}K`);
    });
});

describe('an old listing that already leads at its price', () => {
    const LEADS = [
        [132000, 55, 1],
        [133000, 9],
    ];
    const undercuts = { fillMarketOrderPrice: true, market_autoFillSellStrategy: 'undercut' };

    /** Cancel it, check the prices and post: what the book holds once the old listing is out of it */
    async function repost(after, held) {
        // The game's form opens at the present offers: a held price has to be written over that
        if (held) world.price = after.length ? String(after[0][0]) : '';
        await cancelOld(115);
        await wait(2000);
        await press('main');
        sendBook(after);
        await wait();
        await press('main');
        // A form the press itself had to correct posts on the next one
        if (!world.sales.length) await press('main');
    }

    test.each([
        ['nobody left in the book', [], {}, '132000'],
        ['only dearer sellers left', [[133000, 9]], {}, '132000'],
        [
            'someone else at the price since, for one who undercuts',
            [[132000, 9, 2]],
            undercuts,
            String(nextPriceDown(132000, 0)),
        ],
        ['someone gone under it since', [[131000, 9]], {}, '131000'],
    ])('is joined in one listing: %s', async (_what, after, more, price) => {
        Object.assign(settings, more);
        await open(LEADS);
        expect(label()).toBe(OFFER);
        expect(detail()).toContain('Join your 55 already listed at 132,000: one listing, same place in line.');
        expect(strip()).not.toContain('under');

        await repost(after, price === '132000');
        expect(game.sent).toEqual([['cancel', 1]]);
        expect(world.sales).toEqual([expect.objectContaining({ route: 'list', price, amount: '115' })]);
    });

    test('beside a caller’s held number, the post is told with the joined listing among its units', async () => {
        const told = [];
        bulkSell.addHoldProvider('caller', () => [{ key: CHEESE, units: 1 }], { onPost: (post) => told.push(post) });
        await open(LEADS);
        await repost([], true);
        expect(world.sales).toEqual([expect.objectContaining({ price: '132000', amount: '114' })]);
        expect(told).toEqual([expect.objectContaining({ units: 114, side: 'list', replaces: [1] })]);
    });

    test.each([
        ['who matches', {}, OFFER],
        ['who undercuts, and would go under that seller', undercuts, '✔ Confirm'],
    ])('with a seller ahead at the price, for one %s', async (_what, more, button) => {
        Object.assign(settings, more);
        await open([
            [132000, 9, 0],
            [132000, 55, 1],
        ]);
        expect(label()).toBe(button);
    });

    test.each([
        ['soon after', 1, '132000'],
        ['but not for long', 6, '133000'],
    ])('keeps its price through Stop and a new run %s', async (_what, minutes, price) => {
        await open(LEADS);
        await cancelOld(115);
        await press('stop');
        await wait(minutes * 60 * 1000);
        await open([[133000, 9]]);
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price, amount: '115' })]);
    });

    test('lets go of the price under a form left open too long, and says so first', async () => {
        await open(LEADS);
        await cancelOld(115);
        sendBook([[133000, 9]]);
        await wait(2000);
        await wait(6 * 60 * 1000);
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('the price just changed to 133,000');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '133000', amount: '115' })]);
    });

    test('takes no other listing down to the price it holds', async () => {
        game.listings = [mine(), mine({ id: 2, orderQuantity: 40, price: 150000 })];
        await open([
            [132000, 55, 1],
            [150000, 40, 2],
        ]);
        await cancelOld(115);
        await wait(2000);
        await press('main');
        sendBook([
            [140000, 9],
            [150000, 40, 2],
        ]);
        await wait();
        expect(headline()).toContain('List 115× Cheese @ 132.0K');
    });

    test('is not canceled on a book half a minute old', async () => {
        await open(LEADS);
        await wait(31000);
        await press('main');
        expect(game.sent).toEqual([]);
        expect(label()).toBe('▶ Check price');
        await press('main');
        sendBook(LEADS);
        await wait();
        await press('main');
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test('is left alone when someone stands behind it by the time of the press', async () => {
        await open(LEADS);
        // The game's book moved on with no word of it here: only the press reads it
        world.lastBooks = {
            itemHrid: CHEESE,
            orderBooks: [
                {
                    asks: [
                        { price: 132000, quantity: 55, listingId: 1 },
                        { price: 132000, quantity: 9, listingId: 5001 },
                    ],
                    bids: [],
                },
            ],
        };
        await press('main');
        expect(game.sent).toEqual([]);
        expect(form()).not.toBeNull();
    });
});

describe('several old listings', () => {
    test('take a press each, the dearest first, and one not undercut stays', async () => {
        game.listings = [
            mine({ id: 3, orderQuantity: 7, price: 128000 }),
            mine({ id: 1 }),
            mine({ id: 2, orderQuantity: 40, price: 135000 }),
        ];
        await open([
            [128000, 7, 3],
            [128000, 9],
            [129000, 20],
            [132000, 55, 1],
            [135000, 40, 2],
        ]);
        expect(label()).toBe('Cancel old 40 @ 135,000');
        expect(headline()).toContain('1 of 2');
        part('main').click();
        part('main').click();
        expect(game.sent).toEqual([['cancel', 2]]);
        setBag(100);
        await listings(canceled({ id: 2, orderQuantity: 40, price: 135000 }));
        await wait(1100);
        // The book in hand is from before that cancel, so the next one is not offered on it
        expect(label()).toBe('▶ Check price');
        await wait();
        await press('main');
        sendBook([
            [128000, 7, 3],
            [128000, 9],
            [129000, 20],
            [132000, 55, 1],
        ]);
        await wait(100);
        expect(label()).toBe(OFFER);
        // Too soon after the button changed: a press meant for the first one
        part('main').click();
        expect(game.sent).toHaveLength(1);
        await wait();
        await cancelOld(155);
        expect(game.sent).toEqual([
            ['cancel', 2],
            ['cancel', 1],
        ]);
        sendBook([
            [128000, 7, 3],
            [128000, 9],
        ]);
        await wait(2000);
        expect(headline()).toContain('List 155× Cheese @ 128.0K');
    });

    test('are all left with one press', async () => {
        game.listings = [mine(), mine({ id: 2, orderQuantity: 40, price: 135000 })];
        await open([...UNDERCUT, [135000, 40, 2]]);
        expect(part('leave').textContent).toBe('Leave all 2');
        await press('leave');
        expect(headline()).toContain('List 60× Cheese');
        expect(game.sent).toEqual([]);
    });
});

describe('a listing of the player’s own that has gone from the market', () => {
    const sold = (overrides) =>
        mine({ status: '/market_listing_status/filled', filledQuantity: 55, unclaimedCoinCount: 1, ...overrides });
    /** An own listing at 129,000 beside the one at 132,000, with nobody else in the book */
    const alone = [
        [129000, 55, 2],
        [132000, 55, 1],
    ];

    test('is not another seller to cancel the next one for', async () => {
        game.listings = [mine(), mine({ id: 2, price: 129000 })];
        await press('main');
        await listings(sold({ id: 2, price: 129000 }));
        // Sent before the sale, and here only after it
        sendBook(alone);
        await wait();
        expect(detail()).not.toContain('Someone sells');
        expect(detail()).toContain('Join your 55 already listed at 132,000');
        expect(game.sent).toEqual([]);
    });

    test('is known for gone after a reconnect that sent no message of it', async () => {
        game.listings = [mine(), mine({ id: 2, price: 129000 })];
        await open(alone);
        await press('leave');
        expect(headline()).toContain('List 60× Cheese @ 129.0K');
        game.listings = [mine()];
        await press('retry');
        sendBook(alone);
        await wait();
        expect(detail()).not.toContain('Someone sells');
        expect(game.sent).toEqual([]);
    });

    test('has the prices checked again before another cancel is offered', async () => {
        game.listings = [mine(), mine({ id: 2, orderQuantity: 40, price: 135000 })];
        await open([...UNDERCUT, [135000, 40, 2]]);
        expect(label()).toBe('Cancel old 40 @ 135,000');
        // Whoever bought all of it bought the cheaper ones first
        await listings(sold({ orderQuantity: 55 }));
        await wait();
        expect(label()).toBe('▶ Check price');
        await press('main');
        expect(game.sent).toEqual([]);
        sendBook([
            [135000, 40, 2],
            [135000, 9],
        ]);
        await wait();
        expect(headline()).toContain('List 60× Cheese @ 135.0K');
    });

    test.each([
        ['is asked for under an open form', false, '▶ Check price'],
        ['is there once the game sent it under an open form', true, '✔ Confirm'],
    ])('leaves an old book, and a new one %s', async (_what, sent, then) => {
        await open([
            [132000, 55, 1],
            [132000, 9],
        ]);
        expect(headline()).toContain('List 60× Cheese');
        await listings(mine({ filledQuantity: 15, unclaimedCoinCount: 1900000 }));
        if (sent)
            sendBook([
                [132000, 40, 1],
                [132000, 9],
            ]);
        await press('choice-now');
        await wait();
        expect(label()).toBe(then);
    });

    test('in part has them checked again too', async () => {
        await open();
        await listings(mine({ filledQuantity: 15, unclaimedCoinCount: 1900000 }));
        await wait();
        expect(label()).toBe('▶ Check price');
        await press('main');
        sendBook([
            [129000, 5],
            [132000, 40, 1],
        ]);
        await wait();
        expect(label()).toBe('Cancel old 40 @ 132,000');
        expect(game.sent).toEqual([]);
    });
});

describe('the press on Cancel', () => {
    test('right after the offer appeared sends nothing', async () => {
        await press('main');
        sendBook(UNDERCUT);
        await wait(100);
        expect(label()).toBe(OFFER);
        bulkSell._onMainClick();
        expect(game.sent).toEqual([]);
        await wait();
        await press('main');
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test('twice sends one cancel', async () => {
        await open();
        part('main').click();
        bulkSell._onMainClick();
        await wait(3000);
        bulkSell._onMainClick();
        expect(game.sent).toEqual([['cancel', 1]]);
        expect(label()).toBe('⏳ Waiting…');
    });

    test('for units sold in part since is drawn again and sends nothing', async () => {
        await open();
        game.listings = [mine({ filledQuantity: 15, unclaimedCoinCount: 1900000 })];
        await press('main');
        expect(game.sent).toEqual([]);
        expect(label()).toBe('Cancel old 40 @ 132,000');
        await cancelOld(100, canceled({ filledQuantity: 15 }));
        expect(game.sent).toEqual([['cancel', 1]]);
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 100× Cheese');
    });

    test('for a listing sold out since opens the form for the new units', async () => {
        await open();
        await listings(
            mine({ status: '/market_listing_status/filled', filledQuantity: 55, unclaimedCoinCount: 7000000 })
        );
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 60× Cheese');
        expect(strip()).not.toContain('old listing');
        expect(game.sent).toEqual([]);
    });

    test('after the cheaper seller has gone sends nothing', async () => {
        await open();
        world.lastBooks = {
            itemHrid: CHEESE,
            orderBooks: [{ asks: [{ price: 132000, quantity: 55, listingId: 1 }], bids: [] }],
        };
        await press('main');
        expect(game.sent).toEqual([]);
        // Nobody is under it now, so the offer is to join it, and that is a press of its own
        expect(detail()).toContain('Join your 55 already listed at 132,000');
    });

    test('on old prices sends nothing and says so', async () => {
        await open();
        await wait(6 * 60 * 1000);
        await press('main');
        expect(game.sent).toEqual([]);
        expect(detail()).toContain('hese prices are old');
        await press('retry');
        sendBook(UNDERCUT);
        await wait();
        await press('main');
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test.each(['favorite', 'locked'])('for an item made %s since skips it uncanceled', async (how) => {
        settings.market_bulkSellHoldFavorites = true;
        await open();
        game[how].add(CHEESE);
        await press('main');
        expect(game.sent).toEqual([]);
        expect(headline()).toContain('Skipped');
    });

    test('for a bag emptied since cancels nothing', async () => {
        await open();
        setBag(0);
        await press('main');
        expect(game.sent).toEqual([]);
        expect(headline()).toContain('no longer in inventory');
    });

    test('while disconnected or for another character sends nothing', async () => {
        await open();
        game.connected = false;
        await press('main');
        expect(detail()).toContain('disconnected');
        game.connected = true;
        game.id = 'bob';
        await press('main');
        expect(game.sent).toEqual([]);
    });

    test('with the setting off sends nothing', async () => {
        await open();
        settings.market_bulkSellAssistant = false;
        await press('main');
        expect(game.sent).toEqual([]);
    });
});

describe('an answer that is missing or late', () => {
    test('offers the cancel again with a word on it, and never sends by itself', async () => {
        await open();
        await press('main');
        await wait(60000);
        expect(game.sent).toEqual([['cancel', 1]]);
        expect(label()).toBe(OFFER);
        expect(detail()).toContain('he game has not answered');
        await press('leave');
        // The cancel may still have gone through, so the prices are asked for again
        expect(headline()).toContain('60 to post');
        await press('main');
        sendBook(UNDERCUT);
        await wait();
        expect(detail()).toContain('Check My Listings');
    });

    test('is still taken in after Skip, and says where the units are', async () => {
        await open();
        part('main').click();
        await press('skip');
        expect(strip()).toContain('the cancel was sent and the game has not answered');
        setBag(115);
        await listings(canceled());
        expect(detail()).toContain('55 from the old listing are in your inventory.');
        await wait(5000);
        expect(world.navigations).toBe(1);

        await press('retry');
        await wait();
        sendBook([[129000, 5]]);
        await wait();
        expect(headline()).toContain('List 115× Cheese');
    });

    test('is still taken in after Stop, and a new run posts all of it', async () => {
        await open();
        part('main').click();
        await press('stop');
        setBag(115);
        await listings(canceled());
        expect(detail()).toContain('55 Cheese from the old listing are in your inventory.');
        expect(detailShown()).toBe(true);
        await open([[129000, 5]]);
        expect(headline()).toContain('List 115× Cheese');
        await press('main');
        setBag(0);
        await wait(3000);
        await press('main');
        expect(strip()).not.toContain('old listing');
    });

    test('that is an error from the game offers it again', async () => {
        await open();
        part('main').click();
        game.notice({ level: 'error', key: 'errorNotification.tooFast' });
        await wait();
        expect(detail()).toContain('he game said: tooFast');
        expect(label()).toBe(OFFER);
        expect(game.sent).toHaveLength(1);
    });

    test('with the row gone from the list goes on with what the bag holds', async () => {
        await open();
        part('main').click();
        setBag(115);
        game.listings = [];
        await wait(9000);
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 115× Cheese');
    });

    test('with units late to the bag says so and does not post without them on the first press', async () => {
        await open();
        part('main').click();
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(5000);
        expect(headline()).toContain('List 60× Cheese');
        expect(detail()).toContain('55 from the old listing are canceled but not in your inventory yet.');
        await press('main');
        expect(world.sales).toEqual([]);
        setBag(115);
        await press('main');
        if (!world.sales.length) await press('main');
        expect(world.sales).toHaveLength(1);
        expect(world.sales[0].amount).toBe('115');
    });
});

describe('units that came back', () => {
    test('with no message of it, as after a reconnect, are not sold off by a rule either', async () => {
        await open();
        part('main').click();
        await wait(9000);
        await press('leave');
        game.listings = [];
        setBag(115);
        settings.market_bulkSellMinListingValue = 1e12;
        await press('main');
        sendBook([[129000, 5]]);
        await wait();
        expect(world.opened).toEqual(['list']);
        expect(headline()).toContain('List 115× Cheese');
    });

    test('with no message of it stay out of a Sell Now form already open', async () => {
        await open();
        part('main').click();
        await wait(9000);
        await press('leave');
        settings.market_bulkSellMinListingValue = 1e12;
        await press('main');
        sendBook(UNDERCUT);
        await wait();
        expect(world.opened).toEqual(['now']);
        game.listings = [];
        setBag(115);
        await press('main');
        await press('main');
        expect(world.sales).toEqual([]);
    });

    test('while a Sell Now form was open for the others are not sold with them', async () => {
        await open();
        part('main').click();
        await wait(9000);
        await press('leave');
        await press('main');
        settings.market_bulkSellMinListingValue = 1e12;
        sendBook(UNDERCUT);
        await wait();
        expect(headline()).toContain('Insta-sell 60× Cheese');
        setBag(115);
        await listings(canceled());
        await press('main');
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('an’t confirm');
        await press('retry');
        await wait();
        sendBook([[129000, 5]]);
        await wait();
        expect(headline()).toContain('List 115× Cheese');
    });

    test('are not sold now by a form whose count never changed', async () => {
        await open();
        part('main').click();
        await wait(9000);
        await press('leave');
        await press('main');
        settings.market_bulkSellMinListingValue = 1e12;
        sendBook(UNDERCUT);
        await wait();
        // The new units went elsewhere in the same moment, so the bag holds as many as before
        await listings(canceled({ orderQuantity: 60 }));
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('this is to be listed');
    });

    test('late to an emptied bag can be opened again once they are there', async () => {
        await open();
        part('main').click();
        setBag(0);
        await listings(canceled());
        await wait(4000);
        expect(headline()).toContain('no longer in inventory');
        expect(detail()).toContain('55 from the old listing are canceled but not in your inventory yet.');
        setBag(55);
        await press('retry');
        sendBook([[129000, 5]]);
        await wait();
        expect(headline()).toContain('List 55× Cheese');
    });

    test('are in the count beside what a reservation keeps back', async () => {
        world.kept = 10;
        await open();
        await cancelOld(115);
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 105× Cheese');
    });

    test('are named when the item was locked meanwhile, and the run goes on with Next', async () => {
        game.items = [stack(CHEESE, 60), stack(MILK, 4)];
        await open();
        part('main').click();
        game.locked.add(CHEESE);
        game.items = [stack(CHEESE, 115), stack(MILK, 4)];
        await listings(canceled());
        await wait(4000);
        expect(headline()).toContain('locked');
        expect(detail()).toContain('55 from the old listing are in your inventory.');
        await press('main');
        expect(headline()).toContain('Checking Milk');
        sendBook([[50, 5]]);
        await wait();
        expect(headline()).toContain('List 4× Milk');
        expect(detail()).not.toContain('old listing');
        await press('stop');
        expect(detail()).toContain('55 Cheese from the old listing are in your inventory.');
    });

    test('stay named after part of the whole was sold', async () => {
        await open();
        await cancelOld(115);
        sendBook([[129000, 5]]);
        await wait(2000);
        await press('main');
        setBag(40);
        await wait(3000);
        expect(headline()).toContain('40 left after the sale');
        expect(detail()).toContain('40 from the old listing are in your inventory.');
    });

    test('are never sold off by a rule', async () => {
        await open();
        await cancelOld(115);
        settings.market_bulkSellMinListingValue = 1e12;
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 115× Cheese');
        expect(world.opened).toEqual(['list']);
        expect(detail()).toContain('nits of your old listing came back');
    });

    test('are never sold off to the vendor', async () => {
        await open();
        await cancelOld(115);
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = 500000;
        const vendor = vi.spyOn(bulkSell, '_openVendorSell');
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(vendor).not.toHaveBeenCalled();
        vendor.mockRestore();
        expect(world.opened).toEqual(['list']);
        expect(world.sales).toEqual([]);
    });

    test('are listed at a price of the player’s own when nobody is left in the book', async () => {
        await open();
        await cancelOld(115);
        sendBook([], []);
        await wait(2000);
        expect(headline()).toContain('nobody is selling this');
        await press('main');
        expect(world.sales).toEqual([]);
    });

    test('are not priced after their own row in a book that still has it', async () => {
        await open();
        await cancelOld(115);
        sendBook([[132000, 55, 1]]);
        await wait(2000);
        expect(headline()).toContain('nobody is selling this');
    });

    test('are sold now when the player presses Now, and the strip says so', async () => {
        await open();
        await cancelOld(115);
        sendBook([[129000, 5]]);
        await wait(2000);
        await press('choice-now');
        await wait();
        expect(headline()).toContain('Insta-sell 115× Cheese');
        expect(detail()).toContain('this also sells the 55 from your old listing');
        await press('main');
        expect(world.sales).toHaveLength(1);
    });

    test('stay in reach when the form is closed for a long time', async () => {
        await open();
        await cancelOld(115);
        sendBook([[129000, 5]]);
        await wait(2000);
        form().remove();
        await wait(60 * 60 * 1000);
        expect(headline()).toContain('115 not posted yet');
        expect(detail()).toContain('55 from the old listing are in your inventory.');
        await press('main');
        sendBook([[126000, 5]]);
        await wait();
        expect(headline()).toContain('List 115× Cheese @ 126.0K');
        await press('main');
        setBag(0);
        await wait(3000);
        expect(world.sales).toHaveLength(1);
        expect(strip()).not.toContain('old listing');
    });

    test('that were canceled in another tab are counted once', async () => {
        await open();
        setBag(115);
        await listings(canceled());
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(game.sent).toEqual([]);
        expect(headline()).toContain('List 115× Cheese');
        expect(bulkSell._canceled.lines()).toEqual(['55 from the old listing are in your inventory.']);
    });

    test('are named when Bulk Sell is turned off, and nothing more is canceled', async () => {
        await open();
        await cancelOld(115);
        bulkSell.disable();
        await wait(60000);
        expect(document.body.textContent).toContain('55 Cheese from the old listing are in your inventory.');
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test('are not taken for the next character’s', async () => {
        await open();
        await cancelOld(115);
        bulkSell.disable();
        await bulkSell.initialize();
        expect(bulkSell._canceled.size).toBe(0);
    });

    test('are found in My Listings after a reload', async () => {
        game.listings = [canceled({ unclaimedItemCount: 55 })];
        await open([[129000, 5]]);
        expect(label()).toBe('Collect 55');
        await press('leave');
        expect(headline()).toContain('List 60× Cheese');
        expect(detail()).toContain('wait in My Listings');
    });

    test('left in My Listings do not keep the rules or the vendor off, nor are called back', async () => {
        game.listings = [canceled({ unclaimedItemCount: 55 })];
        settings.market_bulkSellMinListingValue = 1e12;
        await open([[129000, 5]]);
        await press('leave');
        expect(headline()).toContain('Insta-sell 60× Cheese');
        expect(detail()).not.toContain('came back');
        expect(detail()).toContain('55 from the old listing are canceled and wait in My Listings');
        await press('main');
        expect(world.sales).toMatchObject([{ route: 'now', amount: '60' }]);
    });

    test('left in My Listings and collected while a Sell Now form is open are not sold with it', async () => {
        game.listings = [canceled({ unclaimedItemCount: 55 })];
        settings.market_bulkSellMinListingValue = 1e12;
        await open([[129000, 5]]);
        await press('leave');
        setBag(115);
        await listings(canceled());
        await press('main');
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('an’t confirm');
    });

    test('late to the bag are said to be once, and the next press posts without them', async () => {
        await open();
        part('main').click();
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(5000);
        await press('main');
        expect(world.sales).toEqual([]);
        await press('main');
        expect(world.sales).toMatchObject([{ amount: '60' }]);
    });

    test('in the bag after the word that they are not, are on the strip before they are posted', async () => {
        await open();
        part('main').click();
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(5000);
        await press('main');
        expect(detail()).toContain('press again to post without them');
        setBag(115);
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('List 115× Cheese');
        expect(detail()).toContain('this now posts 115');
        await press('main');
        expect(world.sales).toMatchObject([{ amount: '115' }]);
    });

    test('in the bag before the first press are on the strip before they are posted', async () => {
        await open();
        part('main').click();
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(5000);
        expect(headline()).toContain('List 60× Cheese');
        setBag(115);
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('List 115× Cheese');
        await press('main');
        expect(world.sales).toMatchObject([{ amount: '115' }]);
    });

    test('do not hold every press while the item is being produced', async () => {
        await open();
        await cancelOld(115);
        sendBook([[129000, 5]]);
        await wait(2000);
        expect(headline()).toContain('List 115× Cheese');
        setBag(116);
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('List 116× Cheese');
        setBag(117);
        await press('main');
        expect(world.sales).toMatchObject([{ amount: '116' }]);
    });

    test('are waited for with a press of their own where the count had changed before', async () => {
        await open();
        part('main').click();
        await listings(canceled());
        sendBook([[129000, 5]]);
        await wait(5000);
        setBag(61);
        await press('main');
        expect(headline()).toContain('List 61× Cheese');
        setBag(116);
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('List 116× Cheese');
        setBag(117);
        await press('main');
        expect(world.sales).toMatchObject([{ amount: '116' }]);
    });

    test('are not called uncanceled by any ending', async () => {
        const seen = [];
        await open();
        await cancelOld(115);
        for (const name of ['skip', 'main', 'stop']) {
            await press(name);
            seen.push(strip());
        }
        expect(seen[0]).toContain('55 from the old listing are in your inventory.');
        expect(seen[2]).toContain('55 Cheese from the old listing are in your inventory.');
        expect(seen.join(' ')).not.toMatch(/not cancel|nothing was cancel/i);
    });
});

/** The bag's cheese tile, whose click opens the item menu with its vendor sale */
function vendorTile() {
    const tile = document.createElement('div');
    tile.className = 'Inventory_items__a';
    tile.innerHTML =
        '<div class="Item_itemContainer__a"><div class="Item_item__a"><svg><use href="/items.svg#cheese"></use></svg></div></div>';
    tile.querySelector('.Item_item__a').addEventListener('click', () => {
        if (document.querySelector('.Item_actionMenu__a')) return;
        const menu = document.createElement('div');
        menu.className = 'Item_actionMenu__a';
        menu.innerHTML = '<div class="Item_name__a">60 Cheese</div><button>Sell For 30,000,000 Coins</button>';
        document.body.appendChild(menu);
    });
    document.body.appendChild(tile);
}

describe('a press meant for what the button did before', () => {
    /** Until the main button stands for a sale, then a press on it at once */
    const pressAsItChanges = async () => {
        for (let tick = 0; tick < 200 && bulkSell.state !== 'awaiting_confirm'; tick++) await wait(10);
        expect(bulkSell.state).toBe('awaiting_confirm');
        await wait(100);
        const confirm = vi.spyOn(bulkSell, '_onConfirmClick');
        bulkSell._onMainClick();
        await wait(50);
        expect(confirm).not.toHaveBeenCalled();
        expect(part('main').disabled).toBe(true);
        await wait();
        expect(part('main').disabled).toBe(false);
        bulkSell._onMainClick();
        expect(confirm).toHaveBeenCalledTimes(1);
        confirm.mockRestore();
    };

    test('does not sell to the vendor when the offer to cancel turns into that', async () => {
        vendorTile();
        await open();
        expect(label()).toBe(OFFER);
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = 500000;
        // The press finds the vendor pays more, so it cancels nothing and the item menu opens
        part('main').click();
        await pressAsItChanges();
        expect(game.sent).toEqual([]);
    });

    test('does not post the listing a missing Sell button turned the sale into', async () => {
        settings.market_bulkSellMinListingValue = 1e12;
        world.noSellButton = true;
        game.listings = [];
        part('main').click();
        await wait(10);
        sendBook([[129000, 5]]);
        await pressAsItChanges();
        await wait();
        expect(world.sales).toHaveLength(1);
        expect(world.opened).toEqual(['list']);
    });

    test('does not sell to the vendor when a new order book turns the offer to cancel into that', async () => {
        vendorTile();
        await open();
        expect(label()).toBe(OFFER);
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = 500000;
        sendBook(UNDERCUT);
        await pressAsItChanges();
        expect(game.sent).toEqual([]);
    });

    test('does not cancel a listing for a player pressing on to the sale', async () => {
        part('main').click();
        await wait(10);
        sendBook(UNDERCUT);
        await wait(50);
        expect(label()).toBe(OFFER);
        part('main').click();
        await wait();
        expect(game.sent).toEqual([]);
        await press('main');
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test('does not sell as Leave it brings the form up', async () => {
        await open();
        part('leave').click();
        await pressAsItChanges();
    });

    test('does not sell as Check price brings the form up', async () => {
        await open();
        await cancelOld(115);
        await wait(2000);
        expect(label()).toBe('▶ Check price');
        part('main').click();
        await wait(10);
        sendBook([[128000, 5]]);
        await pressAsItChanges();
    });

    test('does not sell as another choice brings its form up, pressed before the first one opened or after', async () => {
        game.listings = [];
        await open([[129000, 5]]);
        part('choice-now').click();
        expect(bulkSell.state).toBe('preparing');
        await pressAsItChanges();
        expect(world.opened).toEqual(['list', 'now']);
        await press('stop');

        sellChoices.stop();
        store.data.clear();
        world.opened = [];
        part('main').click();
        await wait(10);
        part('choice-now').click();
        await wait(10);
        sendBook([[129000, 5]]);
        await pressAsItChanges();
    });

    test('does not post the listing a sale turns into once its buy orders are gone', async () => {
        settings.market_bulkSellMinListingValue = 1e12;
        game.listings = [];
        await open([[129000, 5]]);
        expect(world.opened).toEqual(['now']);
        sendBook([[129000, 5]], []);
        part('main').click();
        expect(bulkSell.state).toBe('preparing');
        await pressAsItChanges();
        expect(world.opened).toEqual(['now', 'list']);
    });

    test('does not pass an item over as it skips itself, or as its form is closed with nothing sold', async () => {
        game.items = [stack(CHEESE, 60), stack(MILK, 4), stack(SWORD, 2)];
        game.listings = [];
        const refusedAsNext = async () => {
            for (let tick = 0; tick < 1000 && !/Next/.test(label()); tick++) await wait(10);
            await wait(50);
            const { navigations } = world;
            bulkSell._onMainClick();
            await wait(20);
            expect(world.navigations).toBe(navigations);
            await wait();
        };
        part('main').click();
        await refusedAsNext();
        expect(headline()).toContain('no market data');
        await open([[129000, 5]]);
        form().remove();
        await wait(250);
        expect(part('main').disabled).toBe(true);
        for (let tick = 0; tick < 1000 && bulkSell._afterCloseWatch; tick++) await wait(10);
        await refusedAsNext();
    });
});

describe('a plain run', () => {
    /** Until the main button stands for this, then 50 ms more */
    const appears = async (what) => {
        // It says Confirm, dimmed, while the item is still being checked
        const there = () => label().includes(what) && bulkSell.state !== 'preparing';
        for (let tick = 0; tick < 1000 && !there(); tick++) await wait(10);
        expect(there()).toBe(true);
        await wait(50);
        expect(part('main').disabled).toBe(false);
    };
    /** Confirm takes the press at once, and sells as soon as the game's form is filled in, which takes 200 ms */
    const confirmSale = async () => {
        await appears('Confirm');
        const confirm = vi.spyOn(bulkSell, '_onConfirmClick');
        part('main').click();
        expect(confirm).toHaveBeenCalledTimes(1);
        confirm.mockRestore();
        await wait(200);
        const before = world.sales.length;
        part('main').click();
        await wait(10);
        expect(world.sales).toHaveLength(before + 1);
    };

    test.each([
        ['list', 0],
        ['now', 1e12],
    ])('takes every press 50 ms after its button appears (%s)', async (route, minListingValue) => {
        settings.market_bulkSellMinListingValue = minListingValue;
        game.listings = [];
        game.items = [stack(CHEESE, 60), stack(MILK, 4), stack(SWORD, 2)];
        await appears('Bulk Sell');
        part('main').click();
        for (let sold = 1; sold <= 3; sold++) {
            await wait(10);
            expect(world.navigations).toBe(sold);
            sendBook([[129000, 5]]);
            await confirmSale();
            expect(world.sales.map((sale) => sale.route)).toEqual(Array(sold).fill(route));
            game.items = game.items.slice(1);
            await appears('Next');
            part('main').click();
        }
        await appears('Bulk Sell');
    });

    test('takes the press on a sale to the vendor as soon', async () => {
        vendorTile();
        game.listings = [];
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = 500000;
        part('main').click();
        await wait(10);
        sendBook([[129000, 5]]);
        await appears('Confirm');
        expect(bulkSell.decision.vendor).toBe(true);
        const confirm = vi.spyOn(bulkSell, '_onConfirmClick');
        part('main').click();
        expect(confirm).toHaveBeenCalledTimes(1);
        confirm.mockRestore();
    });

    test('starts again as soon after Stop, and goes on as soon after Skip and Retry', async () => {
        game.listings = [];
        game.items = [stack(CHEESE, 60), stack(MILK, 4)];
        await open([[129000, 5]]);
        part('stop').click();
        // Stop leaves the game's form to the player, who closes it
        form().remove();
        await appears('Bulk Sell');
        part('main').click();
        await wait(10);
        expect(world.navigations).toBe(2);
        sendBook([[129000, 5]]);
        await appears('Confirm');
        part('retry').click();
        await wait(700);
        sendBook([[129000, 5]]);
        await appears('Confirm');
        part('skip').click();
        await wait(700);
        sendBook([[129000, 5]]);
        await confirmSale();
        expect(world.sales.map(({ itemHrid }) => itemHrid)).toEqual([MILK]);
    });
});

describe('the end of a run', () => {
    /** Sell the step in hand, the bag then holding these */
    const sell = async (...left) => {
        sendBook([[129000, 5]]);
        await wait();
        part('main').click();
        await wait(10);
        game.items = left;
        await wait();
    };
    beforeEach(() => {
        game.listings = [];
        game.items = [stack(CHEESE, 60), stack(MILK, 4), stack(SWORD, 2)];
    });

    test('says how many stacks were sold and how many skipped', async () => {
        await press('main');
        await wait(3000);
        expect(headline()).toContain('no market data');
        expect(detail()).toContain('Press Next for the next item.');
        await press('main');
        await sell(stack(CHEESE, 60), stack(SWORD, 2));
        await press('main');
        await sell(stack(CHEESE, 60));
        expect(headline()).toContain('dealt with');
        expect(detail()).not.toContain('Press Next');
        await press('main');
        expect(headline()).toBe('Done — 2 of 3 stacks handled, 1 skipped');
    });

    test('counts a stack skipped at first and sold after ↻ as handled, and one closed unsold as skipped', async () => {
        await press('main');
        await wait(3000);
        await press('retry');
        await sell(stack(MILK, 4), stack(SWORD, 2));
        await press('main');
        sendBook([[129000, 5]]);
        await wait();
        form().remove();
        await wait(3000);
        await press('main');
        await wait(3000);
        expect(headline()).toContain('no market data');
        expect(detail()).toBe('Press ↻ to open this one again.');
        await press('main');
        expect(headline()).toBe('Done — 1 of 3 stacks handled, 2 skipped');
    });

    test('counts a stack skipped at first and sold to the vendor after ↻ as handled', async () => {
        vendorTile();
        settings.market_bulkSellVendorCheck = true;
        game.details[CHEESE].sellPrice = 500000;
        game.items = [stack(CHEESE, 60)];
        await press('main');
        await wait(3000);
        expect(headline()).toContain('no market data');
        await press('retry');
        sendBook([[129000, 5]]);
        await wait();
        expect(bulkSell.decision.vendor).toBe(true);
        document.querySelector('.Item_actionMenu__a').remove();
        game.items = [];
        await wait();
        await press('main');
        expect(headline()).toBe('Done — 1 stack handled');
    });

    test('counts a stack sold in part as handled where the rest was skipped', async () => {
        game.items = [stack(CHEESE, 60)];
        await press('main');
        await sell(stack(CHEESE, 9));
        expect(headline()).toContain('9 left after the sale');
        await press('main');
        await press('skip');
        await wait();
        if (bulkSell.state !== 'done') await press('main');
        expect(headline()).toBe('Done — 1 stack handled');
    });
});

describe('the panel’s ✕', () => {
    const close = () => document.querySelector(`.${CHIP}-close`).click();
    const running = () => !['idle', 'done'].includes(bulkSell.state);
    beforeEach(() => {
        bulkSell.panelVisible = true;
        game.listings = [];
    });

    test('closes it before a run', () => {
        close();
        expect(document.getElementById(CHIP)).toBeNull();
        expect(bulkSell.panelVisible).toBe(false);
    });

    test('closes it after one', async () => {
        await open([[129000, 5]]);
        part('main').click();
        await wait(10);
        game.items = [];
        await wait();
        await press('main');
        expect(bulkSell.state).toBe('done');
        close();
        expect(document.getElementById(CHIP)).toBeNull();
        expect(bulkSell.panelVisible).toBe(false);
    });

    test('closes it and ends a run in progress', async () => {
        await open([[129000, 5]]);
        expect(running()).toBe(true);
        close();
        expect(document.getElementById(CHIP)).toBeNull();
        expect(running()).toBe(false);
    });
});

describe('a market page already open on the item, whose book the game does not send again', () => {
    /** The page was opened this long ago, before the run */
    const pageOpen = (asks, ago = 20000, itemHrid = CHEESE) => {
        world.lastBooksAt = Date.now() - ago;
        world.lastBooks = {
            itemHrid,
            orderBooks: [
                {
                    asks: asks.map(([price, quantity, listingId = 90]) => ({ price, quantity, listingId })),
                    bids: [{ price: 90000, quantity: 1000, listingId: 91 }],
                },
            ],
        };
    };
    const start = async () => {
        await press('main');
        await wait(3000);
    };
    afterEach(() => (world.lastBooksAt = 0));

    test('is sold from the book already here, with no second request', async () => {
        pageOpen([
            [132000, 55, 1],
            [132000, 9],
        ]);
        await start();
        expect(headline()).toContain('List 60× Cheese @ 132.0K');
        expect(world.navigations).toBe(1);
        await press('main');
        expect(world.sales).toHaveLength(1);
    });

    test('has an old book asked for again with a press, not skipped', async () => {
        game.listings = [];
        pageOpen([[132000, 55]], 10 * 60 * 1000);
        await start();
        expect(label()).toBe('▶ Check price');
        expect(world.navigations).toBe(1);
        await press('main');
        expect(world.navigations).toBe(2);
        sendBook([[126000, 5]]);
        await wait();
        expect(headline()).toContain('@ 126.0K');
    });

    test('has a book from before the step asked for again before a cancel is offered on it', async () => {
        pageOpen(UNDERCUT);
        await start();
        expect(label()).toBe('▶ Check price');
        await press('main');
        sendBook(UNDERCUT);
        await wait();
        expect(label()).toBe(OFFER);
    });

    test('is listed without the offer when the game sends no book the second time either', async () => {
        pageOpen(UNDERCUT);
        await start();
        await start();
        expect(headline()).toContain('List 60× Cheese @ 129.0K');
        expect(game.sent).toEqual([]);
    });

    test('is skipped when the book stays old the second time', async () => {
        pageOpen(UNDERCUT, 10 * 60 * 1000);
        await start();
        await start();
        expect(headline()).toContain('no market data');
    });

    test('is never priced from a book older than the end of one’s own listing', async () => {
        await open();
        world.lastBooksAt = Date.now() - 1000;
        await cancelOld(115);
        await wait(2000);
        expect(label()).toBe('▶ Check price');
        // The page is open already and the game sends nothing, however often it is asked
        for (let asked = 0; asked < 3; asked++) {
            await press('main');
            await wait(3000);
            expect(form()).toBeNull();
            expect(label()).toBe('▶ Check price');
            expect(detail()).toContain('The prices could not be refreshed');
            expect(detail()).toContain('55 from the old listing are in your inventory.');
        }
        expect(world.navigations).toBe(4);
        await press('main');
        sendBook([[126000, 5]]);
        await wait();
        expect(headline()).toContain('List 115× Cheese @ 126.0K');
    });

    test('is not priced from it either once a choice is pressed there', async () => {
        await open();
        world.lastBooksAt = Date.now() - 1000;
        await cancelOld(115);
        await wait(2000);
        await press('main');
        await wait(3000);
        await press('choice-list');
        await wait();
        expect(form()).toBeNull();
        expect(label()).toBe('▶ Check price');
    });

    test('is not used where one’s own listing sold in part or was gone after a reconnect since', async () => {
        await open([[132000, 55, 1]]);
        world.lastBooksAt = Date.now();
        await press('stop');
        await listings(mine({ filledQuantity: 5 }));
        await wait();
        await start();
        expect(label()).toBe('▶ Check price');
        expect(detail()).toContain('could not be refreshed');
        await press('stop');
        world.lastBooksAt = Date.now();
        game.listings = [];
        await start();
        expect(label()).toBe('▶ Check price');
    });

    test('is used where only a listing of another item or level ended', async () => {
        game.listings = [mine(), mine({ id: 2, enhancementLevel: 3 }), mine({ id: 3, itemHrid: MILK })];
        await open([
            [132000, 55, 1],
            [132000, 9],
        ]);
        world.lastBooksAt = Date.now();
        await press('stop');
        await listings(canceled({ id: 2, enhancementLevel: 3 }), canceled({ id: 3, itemHrid: MILK }));
        await start();
        expect(headline()).toContain('List 60× Cheese @ 132.0K');
    });

    test('is taken up when the first book comes late, as while the page still loads', async () => {
        game.listings = [];
        await start();
        expect(headline()).toContain('no market data');
        await wait(2000);
        sendBook([[129000, 5]]);
        await wait(100);
        expect(headline()).toContain('List 60× Cheese @ 129.0K');
        expect(world.navigations).toBe(1);
        // A press meant for Next posts nothing
        part('main').click();
        await wait(1000);
        expect(world.sales).toEqual([]);
        await press('main');
        expect(world.sales).toHaveLength(1);
    });

    test('says there are no orders when that is what the late book holds', async () => {
        game.listings = [];
        await start();
        sendBook([], []);
        await wait();
        expect(headline()).toContain('no orders');
        expect(world.opened).toEqual([]);
    });

    test('is left alone by a late book once the run went on, long after, or with the bag empty', async () => {
        game.listings = [];
        game.items = [stack(CHEESE, 60), stack(MILK, 4)];
        const late = (itemHrid) => {
            world.lastBooks = { itemHrid, orderBooks: [{ asks: [{ price: 129000, quantity: 5 }], bids: [] }] };
            world.events.get('market_item_order_books_updated')({ marketItemOrderBooks: world.lastBooks });
        };
        await start();
        await press('main');
        late(CHEESE);
        await wait();
        expect(world.opened).toEqual([]);
        await wait(2000);
        expect(headline()).toContain('Skipped Milk');
        await wait(20000);
        late(MILK);
        await wait();
        expect(headline()).toContain('Skipped Milk');
        world.lastBooks = null;
        await press('retry');
        await wait(3000);
        game.items = [];
        late(MILK);
        await wait();
        expect(world.opened).toEqual([]);
        expect(headline()).toContain('no longer in inventory');
    });

    test('is asked for again in the next run too', async () => {
        pageOpen(UNDERCUT);
        await start();
        await press('stop');
        await start();
        expect(label()).toBe('▶ Check price');
    });

    test.each([
        ['another item', () => pageOpen([[5, 5]], 1000, MILK)],
        ['no item', () => {}],
    ])('is skipped as before when the last book is of %s', async (_what, set) => {
        set();
        await start();
        expect(headline()).toContain('no market data');
        expect(world.opened).toEqual([]);
    });
});

describe('the strip when the offer turns into the form', () => {
    afterEach(() => vi.unstubAllGlobals());

    test('on a phone keeps the main button on a row of its own at the top, whatever it says', async () => {
        vi.stubGlobal('innerWidth', 412);
        bulkSell._buildPanel();
        const place = () => {
            const { order, flex } = part('main').style;
            return { order, flex };
        };
        await open();
        const offered = place();
        expect(Number(offered.order)).toBeLessThan(0);
        expect(offered.flex).toBe('1 0 100%');
        // Every other control of the row comes after it
        for (const other of part('main').parentElement.children) {
            if (other !== part('main')) expect(Number(other.style.order || 0)).toBeGreaterThan(Number(offered.order));
        }
        await press('leave');
        expect(headline()).toContain('List 60× Cheese');
        expect(place()).toEqual(offered);
        vi.stubGlobal('innerWidth', 1200);
        window.dispatchEvent(new Event('resize'));
        expect(place()).toEqual({ order: '', flex: '' });
    });

    test('keeps the main button as wide as the offer made it until the run is over', async () => {
        const places = () => [...part('main').children].map((span) => span.dataset.label);
        await open();
        expect(places()).toContain(OFFER);
        await press('leave');
        expect(label()).toBe('✔ Confirm');
        expect(places()).toContain(OFFER);
        await press('stop');
        expect(places()).not.toContain(OFFER);
    });

    test('takes no press on any button for a moment', async () => {
        await open();
        part('leave').click();
        for (let tick = 0; tick < 200 && bulkSell.state !== 'awaiting_confirm'; tick++) await wait(10);
        await wait(100);
        for (const name of ['stop', 'skip', 'retry', 'choice-now']) part(name).click();
        await wait(50);
        expect(bulkSell.state).toBe('awaiting_confirm');
        expect(headline()).toContain('List 60× Cheese');
        await wait();
        await press('stop');
        expect(bulkSell.state).toBe('idle');
    });

    test('takes no press as the offer comes up, nor as its prices are asked for', async () => {
        await press('main');
        sendBook(UNDERCUT);
        await wait(100);
        part('stop').click();
        expect(label()).toBe(OFFER);
        await wait();
        await cancelOld(115);
        await wait(3000);
        expect(label()).toBe('▶ Check price');
        part('main').click();
        await wait(50);
        part('stop').click();
        expect(bulkSell.state).toBe('preparing');
    });

    test('takes a press on Stop at once where nothing about an older listing changed', async () => {
        game.listings = [];
        await press('main');
        sendBook([[129000, 5]]);
        for (let tick = 0; tick < 200 && bulkSell.state !== 'awaiting_confirm'; tick++) await wait(10);
        part('stop').click();
        expect(bulkSell.state).toBe('idle');
    });
});

describe('leaving the old listing', () => {
    test('with Leave it posts the new units and sends no cancel', async () => {
        await open();
        await press('leave');
        expect(headline()).toContain('List 60× Cheese @ 129.0K');
        await press('main');
        expect(world.sales).toHaveLength(1);
        expect(game.sent).toEqual([]);
    });

    test('with Skip touches nothing', async () => {
        await open();
        await press('skip');
        await wait(5000);
        expect(game.sent).toEqual([]);
        expect(world.sales).toEqual([]);
    });

    test('with a saved Now that has to list offers no cancel and no word of it', async () => {
        await bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'now' }]);
        await press('main');
        // No buy order, so Now lists
        sendBook(UNDERCUT, []);
        await wait();
        expect(label()).toBe('✔ Confirm');
        expect(headline()).toContain('List 60× Cheese @ 129.0K');
        await press('main');
        expect(world.sales).toHaveLength(1);
        expect(game.sent).toEqual([]);
    });

    test('with Now and no buy order lists the new units, and Auto brings the offer back', async () => {
        await press('main');
        sendBook(UNDERCUT, []);
        await wait();
        expect(label()).toBe(OFFER);
        await press('choice-now');
        expect(label()).toBe('✔ Confirm');
        expect(headline()).toContain('List 60× Cheese @ 129.0K');
        await wait(1000);
        await press('choice-auto');
        await wait(1000);
        expect(label()).toBe(OFFER);
        expect(form()).toBeNull();
        await press('main');
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test.each(['auto', 'list'])('with Leave it stays left when the choice goes to %s', async (choice) => {
        await bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'list' }]);
        if (choice === 'list')
            await bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'auto' }]);
        await open();
        await press('leave');
        await press(`choice-${choice}`);
        await wait(1000);
        expect(headline()).toContain('List 60× Cheese');
        expect(game.sent).toEqual([]);
    });

    test('with Now sells the new units and cancels nothing', async () => {
        await open();
        await press('choice-now');
        expect(headline()).toContain('Insta-sell 60× Cheese');
        expect(game.sent).toEqual([]);
    });
});
