/** @vitest-environment happy-dom
 *
 * Bulk Sell with a listing form open while the market moves: the strip and the form go to the price the present book
 * gives, and a press made on the old one posts nothing.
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
    game.listings = [];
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
const { buildPlacedListing } = await import('../../__fixtures__/wire/market.js');

/** One of the player's own cheese listings; the user's own case by default */
const mine = (overrides = {}) => buildPlacedListing({ id: 1, orderQuantity: 55, price: 132000, ...overrides });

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

/** From the strip to the offer, or to the form when nothing is offered. The dead time is over */
async function open(asks, bids) {
    await press('main');
    sendBook(asks, bids);
    await wait();
}

const detail = () => part('detail').textContent;
const strip = () => `${headline()} ${detail()}`;
const form = () => document.querySelector('.Modal_modalContainer__a');
const amount = () => form()?.querySelector('[class*="quantityInputs"] input').value;

const price = () => form()?.querySelector('[class*="priceInputs"] input').value;

/** The user's own case: a form open at the lowest offer of 356,400 */
const opened = async () => {
    await open([[356400, 5]], [[300000, 9]]);
    expect(headline()).toContain('List 60× Cheese @ 356.4K');
    expect(price()).toBe('356400');
};

describe('a cheaper offer while the form is open', () => {
    test('is followed by the strip and the form before the press', async () => {
        await opened();
        sendBook(
            [
                [355200, 3],
                [356400, 5],
            ],
            [[300000, 9]]
        );
        await wait();
        expect(headline()).toContain('List 60× Cheese @ 355.2K');
        expect(price()).toBe('355200');
        expect(amount()).toBe('60');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '355200', amount: '60' })]);
    });

    test('holds a press made in the same moment, once, and says the new price', async () => {
        await opened();
        sendBook(
            [
                [355200, 3],
                [356400, 5],
            ],
            [[300000, 9]]
        );
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('355,200');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '355200' })]);
    });

    test('is seen at the press when no message told of it', async () => {
        await opened();
        world.lastBooks = { itemHrid: CHEESE, orderBooks: [{ asks: [{ price: 355200, quantity: 1, listingId: 9 }] }] };
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('@ 355.2K');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '355200' })]);
    });

    /** A press this long after the book went to a price */
    const pressAfter = async (ask, ms) => {
        sendBook([[ask, 3]], [[300000, 9]]);
        await wait(ms);
        part('main').click();
        await wait(50);
    };

    test('holds a press made just after every drop, not only the first', async () => {
        await opened();
        await pressAfter(355200, 50);
        await wait();
        await pressAfter(354000, 50);
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('354,000');
        await pressAfter(352800, 500);
        expect(world.sales).toEqual([]);
        await wait();
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '352800' })]);
    });

    test('holds the second press of a double one made on the old price', async () => {
        await opened();
        world.lastBooks = { itemHrid: CHEESE, orderBooks: [{ asks: [{ price: 355200, quantity: 1, listingId: 9 }] }] };
        part('main').click();
        await wait(100);
        part('main').click();
        await wait(100);
        expect(world.sales).toEqual([]);
        await wait();
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '355200' })]);
    });

    test('holds one press only where the price goes up at every one', async () => {
        await opened();
        await pressAfter(357600, 400);
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('357,600');
        await pressAfter(358800, 400);
        expect(world.sales).toEqual([expect.objectContaining({ price: '358800' })]);
    });

    test('holds a press after a drop that went up again in part', async () => {
        await opened();
        await pressAfter(357600, 400);
        await wait();
        sendBook([[354000, 3]], [[300000, 9]]);
        await wait(200);
        await pressAfter(355200, 200);
        expect(world.sales).toEqual([]);
    });

    test('is stepped under where the player’s listings are', async () => {
        settings.fillMarketOrderPrice = true;
        settings.market_autoFillSellStrategy = 'follow';
        settings.profitCalc_pricingMode = 'optimistic';
        settings.profitCalc_patientTickSell = true;
        await open([[356400, 5]], [[300000, 9]]);
        sendBook([[355200, 3]], [[300000, 9]]);
        await wait();
        expect(price()).toBe(String(nextPriceDown(355200, 0)));
    });

    test('is not given up for the old price the form fell back to as the stack grew', async () => {
        await opened();
        sendBook([[355200, 3]], [[300000, 9]]);
        await wait();
        setBag(75);
        form().querySelector('[class*="priceInputs"] input').value = '356400';
        await press('main');
        expect(world.sales).toEqual([]);
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '355200', amount: '75' })]);
    });

    test('gone again is followed back up', async () => {
        await opened();
        sendBook([[355200, 3]], [[300000, 9]]);
        await wait();
        sendBook([[357600, 3]], [[300000, 9]]);
        await wait();
        expect(price()).toBe('357600');
    });

    test('is followed with the amount the stack has by then', async () => {
        await opened();
        sendBook([[355200, 3]], [[300000, 9]]);
        await wait();
        setBag(75);
        await press('main');
        if (!world.sales.length) await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '355200', amount: '75' })]);
    });
});

describe('an offer more than 5% under the price the form opened at', () => {
    const FAR = 300000;
    const goTo = async (ask) => {
        sendBook([[ask, 3]], [[200000, 9]]);
        await wait();
    };

    test('is said and not written into the form, which one press then does and the next one posts', async () => {
        await opened();
        await goTo(FAR);
        expect(price()).toBe('356400');
        expect(headline()).toContain('⚠');
        expect(headline()).toContain('@ 356.4K');
        expect(detail()).toContain(
            'Someone now sells at 300,000. Your first press moves the price there and posts nothing; press again to post.'
        );
        await press('main');
        expect(world.sales).toEqual([]);
        expect(headline()).toContain('@ 300.0K');
        expect(price()).toBe('300000');
        expect(detail()).toContain('press again to post');
        expect(detail()).not.toContain('Someone now sells');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '300000' })]);
    });

    test('is not posted by the game’s own button', async () => {
        await opened();
        await goTo(FAR);
        form().querySelector('.confirm').click();
        expect(world.sales).toEqual([expect.objectContaining({ price: '356400' })]);
    });

    test('starts past exactly 5%', async () => {
        await open([[360000, 5]], [[300000, 9]]);
        await goTo(342000);
        expect(price()).toBe('342000');
        await goTo(340800);
        expect(price()).toBe('342000');
        expect(detail()).toContain('Someone now sells at 340,800');
    });

    test('is measured from the opening price, however many small steps lead there', async () => {
        await opened();
        await goTo(344400);
        expect(price()).toBe('344400');
        await goTo(334800);
        expect(price()).toBe('344400');
        expect(detail()).toContain('Someone now sells at 334,800');
    });

    test('is measured from the price a press went to, after that press', async () => {
        await opened();
        await goTo(FAR);
        await press('main');
        await goTo(290400);
        expect(price()).toBe('290400');
        await goTo(270000);
        expect(price()).toBe('290400');
    });

    test('is said again when it comes back after a press went to it and the price rose', async () => {
        await opened();
        await goTo(FAR);
        await press('main');
        expect(price()).toBe('300000');
        await goTo(356400);
        expect(price()).toBe('356400');
        await goTo(FAR);
        expect(price()).toBe('356400');
        expect(detail()).toContain('Someone now sells at 300,000');
    });

    test('is measured from the opening price where the price went above it after a press down', async () => {
        await opened();
        await goTo(FAR);
        await press('main');
        await goTo(450000);
        await goTo(356400);
        expect(price()).toBe('356400');
        await goTo(FAR);
        expect(price()).toBe('356400');
    });

    test('is not reached in steps that go up a little between the drops', async () => {
        await opened();
        await goTo(342000);
        await goTo(345600);
        await goTo(334800);
        expect(price()).toBe('345600');
        expect(detail()).toContain('Someone now sells at 334,800');
    });

    test('gone again leaves no word of it, and one press posts', async () => {
        await opened();
        await goTo(FAR);
        await goTo(356400);
        expect(detail()).not.toContain('Someone now sells');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '356400' })]);
    });

    test('is not counted where the price only comes back from a higher one', async () => {
        await opened();
        await goTo(450000);
        expect(price()).toBe('450000');
        await goTo(356400);
        expect(price()).toBe('356400');
    });

    test('says nothing to a player who then types a price', async () => {
        await opened();
        await goTo(FAR);
        const input = form().querySelector('[class*="priceInputs"] input');
        input.value = '350000';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait();
        expect(detail()).not.toContain('Someone now sells');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '350000' })]);
    });

    test('counts from the first price there was, where the form opened without one', async () => {
        await bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'list' }]);
        await open([], [[200000, 9]]);
        expect(headline()).toContain('nobody is selling this');
        await goTo(356400);
        expect(price()).toBe('356400');
        await goTo(FAR);
        expect(price()).toBe('356400');
        expect(detail()).toContain('Someone now sells at 300,000');
    });

    /** The form at the old price, the warning on the strip, and a press that only goes to the far price */
    const stillWarned = async () => {
        await wait(2000);
        expect(document.querySelectorAll('.Modal_modalContainer__a')).toHaveLength(1);
        expect(price()).toBe('356400');
        expect(headline()).toContain('@ 356.4K');
        expect(detail()).toContain('Someone now sells at 300,000');
        await press('main');
        expect(world.sales).toEqual([]);
        expect(price()).toBe('300000');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ route: 'list', price: '300000' })]);
    };

    test('is still warned of after List is pressed', async () => {
        await opened();
        await goTo(FAR);
        await press('choice-list');
        await stillWarned();
        // The form that was open was still the right one
        expect(world.opened).toEqual(['list']);
    });

    test('is still warned of after Now is pressed and taken back', async () => {
        await opened();
        await goTo(FAR);
        // The game fills the form it opens from the offers of the moment
        world.price = FAR;
        await press('choice-now');
        await wait();
        expect(headline()).toContain('Insta-sell 60× Cheese @ ~200.0K');
        await press('choice-auto');
        await stillWarned();
    });

    test('is still warned of when it came while the Now form was open', async () => {
        await opened();
        await press('choice-now');
        await wait();
        await goTo(FAR);
        await press('choice-list');
        await stillWarned();
    });

    test('that came before the player chose List is not taken for the price by a rule or the vendor', async () => {
        // At the far price a listing earns less over the buy offer than the rule asks for
        settings.market_bulkSellMaxSpreadPct = 35;
        await open([[356400, 5]], [[200000, 9]]);
        await goTo(FAR);
        await press('choice-list');
        await wait();
        await press('choice-auto');
        await stillWarned();
    });

    test('is not warned of again after a choice where a press had gone to it', async () => {
        await opened();
        await goTo(FAR);
        await press('main');
        await press('choice-list');
        await wait(2000);
        expect(price()).toBe('300000');
        expect(detail()).not.toContain('Someone now sells');
    });

    test('is what a form opened again for another choice holds, once a press had gone to it', async () => {
        await opened();
        await goTo(FAR);
        await press('main');
        // The game and price auto-fill price a form they open from the last book, which is this one
        world.price = FAR;
        for (const choice of ['list', 'now', 'auto']) {
            await press(`choice-${choice}`);
            await wait(2000);
        }
        expect(price()).toBe('300000');
        expect(headline()).toContain('List 60× Cheese @ 300.0K');
        expect(detail()).not.toContain('Someone now sells');
        // A further drop is told of again
        await goTo(270000);
        expect(price()).toBe('300000');
        expect(detail()).toContain('Someone now sells at 270,000');
    });

    test('is what the step opens at when it is started over with Retry', async () => {
        await opened();
        await goTo(FAR);
        await press('choice-list');
        await wait();
        await press('retry');
        sendBook([[FAR, 3]], [[200000, 9]]);
        await wait();
        expect(price()).toBe('300000');
        expect(detail()).not.toContain('Someone now sells');
    });

    test('names both prices where the listing goes in under the offer', async () => {
        settings.fillMarketOrderPrice = true;
        settings.market_autoFillSellStrategy = 'follow';
        settings.profitCalc_pricingMode = 'optimistic';
        settings.profitCalc_patientTickSell = true;
        await open([[356400, 5]], [[200000, 9]]);
        await goTo(FAR);
        const under = nextPriceDown(FAR, 0).toLocaleString('en-US');
        expect(detail()).toContain('Someone now sells at 300,000');
        expect(detail()).toContain(`moves the price to ${under} and posts nothing`);
    });
});

describe('an offer under the player’s own listing while the form is open', () => {
    const beside = async () => {
        game.listings = [mine()];
        await open([[132000, 55, 1]]);
        // Alone at the lowest offer it can be joined; left as it is here, and still offered once gone under
        await press('leave');
        expect(headline()).toContain('List 60× Cheese @ 132.0K');
        sendBook([
            [129000, 20],
            [132000, 55, 1],
        ]);
        await wait();
        expect(headline()).toContain('@ 129.0K');
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('129,000, under your old 55 @ 132,000');
    };

    test('is named with the new price where one press finds both', async () => {
        game.listings = [mine()];
        await open([[132000, 55, 1]]);
        await press('leave');
        sendBook([
            [111000, 20],
            [132000, 55, 1],
        ]);
        await wait();
        await press('main');
        expect(world.sales).toEqual([]);
        expect(detail()).toContain('the price just changed to 111,000');
        expect(detail()).toContain('111,000, under your old 55 @ 132,000');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '111000' })]);
    });

    test('holds the press once, and the next one posts', async () => {
        await beside();
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '129000' })]);
        expect(game.sent).toEqual([]);
    });

    test('is answered with the cancel offer on ↻', async () => {
        await beside();
        await press('retry');
        sendBook([
            [129000, 20],
            [132000, 55, 1],
        ]);
        await wait();
        await press('main');
        expect(game.sent).toEqual([['cancel', 1]]);
    });

    test('holds nothing where the player already left that listing', async () => {
        game.listings = [mine()];
        await open([
            [129000, 20],
            [132000, 55, 1],
        ]);
        await press('leave');
        await press('main');
        expect(world.sales).toHaveLength(1);
    });
});

describe('the price stays', () => {
    const stays = async (at = '356400') => {
        await wait();
        expect(price()).toBe(at);
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: at })]);
    };

    test('when the cheaper offer is the player’s own', async () => {
        await opened();
        game.listings = [mine({ id: 1, price: 355200 })];
        sendBook(
            [
                [355200, 55, 1],
                [356400, 5],
            ],
            [[300000, 9]]
        );
        await stays();
    });

    test('at the cheapest of the others when one’s own is lower still', async () => {
        await opened();
        game.listings = [mine({ id: 1, price: 350000 })];
        sendBook(
            [
                [350000, 55, 1],
                [355200, 3],
                [356400, 5],
            ],
            [[300000, 9]]
        );
        await stays('355200');
    });

    test('when the player typed one', async () => {
        await opened();
        const input = form().querySelector('[class*="priceInputs"] input');
        input.value = '400000';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait();
        sendBook([[355200, 3]], [[300000, 9]]);
        // Straight away: nothing about this price has changed, so nothing holds the press
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '400000' })]);
    });

    test('when the player typed a lower one, with no press held for it', async () => {
        await opened();
        const input = form().querySelector('[class*="priceInputs"] input');
        input.value = '340000';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(50);
        expect(headline()).toContain('@ 340.0K');
        await press('main');
        expect(world.sales).toEqual([expect.objectContaining({ price: '340000' })]);
    });

    test('when a far lower offer is one to skip', async () => {
        await opened();
        world.past = { price: 356400, beside: { price: 356400 }, floor: 200000, warning: 'skipped a far lower offer' };
        sendBook(
            [
                [100, 1],
                [356400, 5],
            ],
            [[50, 9]]
        );
        await stays();
    });

    test('when the cheaper offer is a bait and such offers are not skipped', async () => {
        await opened();
        world.usual = { usual: 350000, floor: 200000, ceiling: 700000, warning: null };
        sendBook(
            [
                [100, 1],
                [356400, 5],
            ],
            [[300000, 9]]
        );
        await stays();
    });

    test('when only a setting changed', async () => {
        await opened();
        settings.fillMarketOrderPrice = true;
        settings.market_autoFillSellStrategy = 'undercut';
        sendBook([[356400, 9]], [[300000, 9]]);
        await stays();
    });

    test('when every offer is gone, never at the buy price', async () => {
        await opened();
        sendBook([], [[300000, 9]]);
        await stays();
    });

    test('for another item or level', async () => {
        await opened();
        const now = world.lastBooks;
        world.events.get('market_item_order_books_updated')({
            marketItemOrderBooks: { itemHrid: MILK, orderBooks: [{ asks: [{ price: 5, quantity: 1, listingId: 8 }] }] },
        });
        world.lastBooks = {
            ...now,
            orderBooks: [now.orderBooks[0], { asks: [{ price: 5, quantity: 1, listingId: 8 }] }],
        };
        world.events.get('market_item_order_books_updated')({ marketItemOrderBooks: world.lastBooks });
        await stays();
    });

    test('once the press has gone out', async () => {
        await opened();
        const confirm = form().querySelector('.confirm');
        confirm.replaceWith(confirm.cloneNode(true));
        await press('main');
        sendBook([[355200, 3]], [[300000, 9]]);
        await wait();
        expect(price()).toBe('356400');
    });

    test('and nothing is posted when the new price would pay less than the vendor', async () => {
        await bulkSell.setSellChoices('alice', [{ itemHrid: CHEESE, enhancementLevel: 0, choice: 'list' }]);
        game.details[CHEESE].sellPrice = 200000;
        await opened();
        sendBook([[1000, 3]], [[900, 9]]);
        await wait();
        await press('main');
        expect(world.sales).toEqual([]);
        expect(strip()).toContain('pays less after tax than the vendor');
        expect(detail()).toContain('Can’t confirm: the price just changed; type a price in the form, or press Skip');
    });
});
