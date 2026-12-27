/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    characterId: '30404',
    listings: [],
    settings: {},
    store: new Map(),
    unreadable: false,
    writes: 0,
    gate: null,
    writeGate: null,
    failWrite: false,
    writeListeners: new Set(),
    handlers: {},
    navigate: vi.fn(),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key] ?? false,
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getMarketListings: () => game.listings,
        getItemDetails: () => null,
        on: (name, fn) => (game.handlers[name] ||= new Set()).add(fn),
        off: (name, fn) => game.handlers[name]?.delete(fn),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            if (game.gate) await game.gate;
            if (game.unreadable) return null;
            return { found: game.store.has(key), value: game.store.get(key) ?? null };
        },
        set: async (key, value) => {
            game.store.set(key, value);
            return true;
        },
        update: async (key, mutate) => {
            if (game.writeGate) await game.writeGate;
            if (game.unreadable || game.failWrite) return null;
            const next = mutate(game.store.get(key), game.store.has(key));
            if (next === undefined) return { written: false, value: game.store.get(key) };
            game.writes++;
            game.store.set(key, next);
            return { written: true, value: next };
        },
        onWrite: (listener) => {
            game.writeListeners.add(listener);
            return () => game.writeListeners.delete(listener);
        },
    },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: game.navigate }));
vi.mock('../../api/marketplace.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('./estimated-listing-age.js', () => ({ default: { orderBooksCache: {} } }));
vi.mock('./listing-markers.js', () => ({ default: { all: () => [] }, markerStateFor: () => ({}) }));

import { installRowKeys, removeRowKeys } from '../../__fixtures__/react-row-keys.js';

const { default: listingPins, mergeListingPins, pinKey } = await import('./listing-pins.js');
const { announceSyncPullApplied, isLiveSafeKey, mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { payloadCarriesKey } = await import('../sync/sync-payload.js');
const { default: dragOrder } = await import('./listing-drag-order.js');
const { default: collectable } = await import('./collectable-listings-sort.js');
const { default: priceDisplay } = await import('./listing-price-display.js');
const { default: refreshNavigator } = await import('./listing-refresh-navigator.js');

const KEY = 'marketListingPins_30404';
const DAY = 24 * 60 * 60 * 1000;
const SEEN = 'toolasha_local_marketListingPinSeen_30404';
const on = (at = Date.now()) => ({ pinned: true, at });
const off = (at = Date.now()) => ({ pinned: false, at });
const pinnedKeys = () => Object.keys(game.store.get(KEY) || {}).filter((key) => game.store.get(KEY)[key].pinned);
const heartbeat = async () => {
    for (const fn of game.handlers.market_listings_updated) fn({});
    await settle();
};

const listing = (id, item = `item${id}`, level = 0, isSell = true) => ({
    id,
    itemHrid: `/items/${item}`,
    enhancementLevel: level,
    isSell,
    price: id * 10,
});

let table;
/** The order the game draws the rows in, by listing id */
let gameOrder;

function rowFor(id, { collect = false, stamped = false } = {}) {
    const row = document.createElement('tr');
    row.innerHTML = `<td>Active</td><td>Sell</td><td>0 / 1</td><td>${id}</td><td>${collect ? '<button>Collect</button>' : ''}</td>`;
    row.dataset.id = String(id);
    if (stamped) row.dataset.listingId = String(id);
    return row;
}

function keyRows() {
    const tbody = table.querySelector('tbody');
    const byId = new Map(Array.from(tbody.querySelectorAll('tr'), (row) => [row.dataset.id, row]));
    installRowKeys(
        tbody,
        gameOrder.filter((id) => byId.has(String(id))).map((id) => [byId.get(String(id)), String(id)])
    );
}

function build(listings, options = {}) {
    game.listings = listings;
    gameOrder = listings.map((l) => l.id);
    table = document.createElement('table');
    table.className = 'MarketplacePanel_myListingsTable__x';
    table.innerHTML = '<thead><tr><th>Status</th><th>Type</th><th>Price</th></tr></thead><tbody></tbody>';
    for (const l of listings) table.querySelector('tbody').appendChild(rowFor(l.id, options[l.id]));
    document.body.appendChild(table);
    keyRows();
    stopRunaway(table.querySelector('tbody'));
    return table;
}

/** Two sorters moving each other's rows back would hang the run: stop moving, so the test fails instead */
function stopRunaway(tbody) {
    const append = tbody.appendChild.bind(tbody);
    let moves = 0;
    tbody.appendChild = (node) => (++moves > 500 ? node : append(node));
}

const order = () => Array.from(table.querySelectorAll('tbody tr'), (row) => Number(row.dataset.id));
const row = (id) => table.querySelector(`tr[data-id="${id}"]`);
const pin = (id) => row(id).querySelector('.mwi-listing-pin');
const pressed = (id) => pin(id).getAttribute('aria-pressed');
const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const press = async (id) => {
    pin(id).click();
    await settle();
};
/** Count the row moves a second pass makes */
async function movesOnSecondPass() {
    await settle();
    const moves = [];
    const observer = new MutationObserver((records) => moves.push(...records));
    observer.observe(table.querySelector('tbody'), { childList: true, subtree: true });
    listingPins._apply(table);
    if (collectable.isInitialized) collectable._reorder(table);
    if (dragOrder.isInitialized) dragOrder._decorate(table);
    await settle();
    observer.disconnect();
    return moves.length;
}
async function start({ drag = false, collect = false } = {}) {
    game.settings.market_listingDragOrder = drag;
    game.settings.market_collectableListingsToTop = collect;
    await listingPins.initialize();
    if (drag) {
        await dragOrder.initialize();
        dragOrder._watchTable(table);
    }
    if (collect) {
        collectable.initialize();
        collectable._watchTable(table);
    }
    await settle();
}

beforeEach(() => {
    document.body.innerHTML = '';
    game.characterId = '30404';
    game.settings = { market_listingPins: true };
    game.store = new Map();
    game.unreadable = false;
    game.writes = 0;
    game.gate = null;
    game.writeGate = null;
    game.failWrite = false;
    game.writeListeners = new Set();
    game.handlers = {};
    game.navigate.mockClear();
});

afterEach(() => {
    listingPins.disable();
    dragOrder.cleanup();
    collectable.cleanup();
    priceDisplay.activeSortColumn = null;
    priceDisplay.originalRowOrder = [];
    priceDisplay.sortHeaders = new Map();
    removeRowKeys();
    vi.useRealTimers();
});

describe('the pin button', () => {
    test('pins to the top, unpins back to the game order, and stores the last removal', async () => {
        build([listing(1), listing(2), listing(3)]);
        await start();
        expect(pressed(3)).toBe('false');
        expect(row(3).children[0].textContent).toBe('Active');

        await press(3);
        expect(order()).toEqual([3, 1, 2]);
        expect(pressed(3)).toBe('true');
        expect(pin(3).title).toContain('sell listings of this item at this level pin together');
        expect(pinnedKeys()).toEqual([pinKey('/items/item3', 0, true)]);
        expect(await movesOnSecondPass()).toBe(0);

        await press(3);
        expect(order()).toEqual([1, 2, 3]);
        expect(pressed(3)).toBe('false');
        expect(pinnedKeys()).toEqual([]);
        expect(game.store.get(KEY)[pinKey('/items/item3', 0, true)].pinned).toBe(false);
    });

    test('pinned rows keep the order in force among themselves, not the order they were pinned in', async () => {
        build([listing(1), listing(2), listing(3)]);
        await start();
        await press(3);
        await press(1);
        expect(order()).toEqual([1, 3, 2]);
    });

    test('pins together the same item, level and side only', async () => {
        build([
            listing(1),
            listing(2, 'sword', 0),
            listing(3, 'sword', 5),
            listing(4, 'sword', 0, false),
            listing(5, 'sword', 0),
        ]);
        await start();
        await press(2);
        expect(order()).toEqual([2, 5, 1, 3, 4]);
        expect([2, 3, 4, 5].map(pressed)).toEqual(['true', 'false', 'false', 'true']);
    });

    test('the press does not reach the row, and a row nothing can name gets no button', async () => {
        build([listing(1), listing(2)]);
        const stray = rowFor(99);
        table.querySelector('tbody').appendChild(stray);
        const reached = vi.fn();
        table.addEventListener('click', reached);
        await start();
        await press(2);
        expect(reached).not.toHaveBeenCalled();
        expect(stray.querySelector('.mwi-listing-pin')).toBeNull();
        expect(order()).toEqual([2, 1, 99]);
    });

    test('a row the game keys cannot name is pinned by what the price columns stamped on it', async () => {
        build([listing(1), listing(2)]);
        const stamped = rowFor(99);
        Object.assign(stamped.dataset, { itemHrid: '/items/old', enhancementLevel: '2', isSell: 'false' });
        table.querySelector('tbody').appendChild(stamped);
        await start();
        await press(99);
        expect(order()).toEqual([99, 1, 2]);
        expect(pinnedKeys()).toEqual([pinKey('/items/old', 2, false)]);
    });

    test('a pin survives a relist under a new id, and the listing going away', async () => {
        build([listing(1), listing(2, 'sword')]);
        await start();
        await press(2);

        row(2).remove();
        game.listings = [listing(1)];
        gameOrder = [1];
        keyRows();
        await settle();
        expect(order()).toEqual([1]);
        expect(pinnedKeys()).toHaveLength(1);

        game.listings = [listing(1), listing(7, 'sword')];
        gameOrder = [1, 7];
        table.querySelector('tbody').appendChild(rowFor(7));
        keyRows();
        await settle();
        expect(order()).toEqual([7, 1]);
        expect(pressed(7)).toBe('true');
        expect(await movesOnSecondPass()).toBe(0);
    });

    test('a redraw that adds, reorders and removes rows keeps pins on top and settles', async () => {
        build([listing(1), listing(2), listing(3)]);
        await start();
        await press(3);
        const tbody = table.querySelector('tbody');
        game.listings.push(listing(4, 'item3'));
        gameOrder = [4, 1, 2, 3];
        tbody.prepend(rowFor(4));
        tbody.appendChild(row(1));
        row(2).remove();
        keyRows();
        await settle();
        expect(order()).toEqual([4, 3, 1]);
        expect(await movesOnSecondPass()).toBe(0);
    });
});

describe('with the other sorters', () => {
    test('a column sort: on, changed, off, and unpin while sorted', async () => {
        build([listing(1), listing(2), listing(3)], { 1: { stamped: true }, 2: {}, 3: {} });
        for (const l of game.listings) row(l.id).dataset.price = String(l.price);
        await start();
        await press(2);
        priceDisplay.wireHeaderSorting(table);
        const price = table.querySelectorAll('th')[2];

        price.click();
        await settle();
        expect(order()).toEqual([2, 1, 3]);
        price.click();
        await settle();
        expect(order()).toEqual([2, 3, 1]);
        await press(1);
        expect(order()).toEqual([2, 1, 3]);
        expect(await movesOnSecondPass()).toBe(0);
        await press(1);
        expect(order()).toEqual([2, 3, 1]);
        price.click();
        await settle();
        // The sort is off: pinned first, the rest as the game draws them
        expect(order()).toEqual([2, 1, 3]);
        await press(2);
        expect(order()).toEqual([1, 2, 3]);
    });

    test('collectable rows come after pinned ones, and first within each group', async () => {
        build([listing(1), listing(2), listing(3), listing(4, 'item2')], {
            3: { collect: true },
            4: { collect: true },
        });
        await start({ collect: true });
        await press(2);
        expect(order()).toEqual([4, 2, 3, 1]);
        expect(await movesOnSecondPass()).toBe(0);
        await press(2);
        expect(order()).toEqual([3, 4, 1, 2]);
    });

    test('pins, drag and collectable all on settle', async () => {
        build([listing(1), listing(2), listing(3), listing(4)], { 4: { collect: true } });
        game.store.set('marketListingDragOrder_30404', ['2', '1', '3', '4']);
        await start({ drag: true, collect: true });
        await press(3);
        expect(order()).toEqual([3, 4, 2, 1]);
        expect(await movesOnSecondPass()).toBe(0);
        await press(3);
        expect(order()).toEqual([4, 2, 1, 3]);
        expect(await movesOnSecondPass()).toBe(0);
    });

    test('a dragged order holds within each group and pins are not saved into it', async () => {
        build([listing(1), listing(2), listing(3), listing(4)]);
        game.store.set('marketListingDragOrder_30404', ['1', '2', '3', '4']);
        await start({ drag: true });
        await press(3);
        expect(order()).toEqual([3, 1, 2, 4]);
        expect(await movesOnSecondPass()).toBe(0);

        // The player drags 4 above 1, below the pinned row
        dragOrder._startDrag({ preventDefault() {} }, row(4), table);
        dragOrder._moveRow(row(4), row(1), false);
        await settle();
        expect(order()).toEqual([3, 4, 1, 2]);
        dragOrder._finishDrag(table);
        await settle();
        expect(order()).toEqual([3, 4, 1, 2]);
        // Row 3 keeps its saved place after row 2, and goes back there
        expect(game.store.get('marketListingDragOrder_30404')).toEqual(['4', '1', '2', '3']);

        await press(3);
        expect(order()).toEqual([4, 1, 2, 3]);
    });

    test('dragging one pinned row past another saves that swap and nothing else', async () => {
        build([listing(1), listing(2), listing(3), listing(4)]);
        game.store.set('marketListingDragOrder_30404', ['1', '2', '3', '4']);
        await start({ drag: true });
        await press(2);
        await press(4);
        expect(order()).toEqual([2, 4, 1, 3]);
        const handle = row(4).querySelector('.mwi-listing-drag-handle');
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        await settle();
        expect(order()).toEqual([4, 2, 1, 3]);
        expect(game.store.get('marketListingDragOrder_30404')).toEqual(['1', '4', '3', '2']);
    });

    test('a pinned row dragged past another does not save the collectable lift', async () => {
        build([listing(1), listing(2), listing(3), listing(4)], { 4: { collect: true } });
        game.store.set('marketListingDragOrder_30404', ['1', '2', '3', '4']);
        await start({ drag: true, collect: true });
        for (const id of [1, 2, 4]) await press(id);
        expect(order()).toEqual([4, 1, 2, 3]);
        const handle = row(2).querySelector('.mwi-listing-drag-handle');
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        await settle();
        expect(order()).toEqual([4, 2, 1, 3]);
        expect(game.store.get('marketListingDragOrder_30404')).toEqual(['2', '1', '3', '4']);
    });

    test('the first drag ever does not remember a pinned row at the top', async () => {
        build([listing(1), listing(2), listing(3)]);
        await start({ drag: true });
        await press(3);
        const handle = row(2).querySelector('.mwi-listing-drag-handle');
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        await settle();
        expect(order()).toEqual([3, 2, 1]);
        expect(game.store.get('marketListingDragOrder_30404').indexOf('3')).not.toBe(0);
        expect(row(2).children[0].firstChild.className).toBe('mwi-listing-drag-handle');
    });

    test('a fresh Refresh session goes through the pinned rows first', async () => {
        build([listing(1), listing(2), listing(3)]);
        await start();
        await press(3);
        const bar = document.createElement('div');
        bar.className = 'MarketplacePanel_listingCount__x';
        document.body.appendChild(bar);
        game.settings.market_listingRefreshNavigator = true;
        refreshNavigator.initialize();
        bar.querySelector('button').click();
        expect(game.navigate).toHaveBeenCalledWith('/items/item3', 0);
        refreshNavigator.advanceSession();
        expect(game.navigate).toHaveBeenLastCalledWith('/items/item1', 0);
        refreshNavigator.cleanup();
    });
});

describe('storage', () => {
    test('a failed read keeps stored pins, and a press merges with them', async () => {
        build([listing(1), listing(2)]);
        const stored = { [pinKey('/items/item1', 0, true)]: on() };
        game.store.set(KEY, stored);
        game.unreadable = true;
        await start();
        await press(2);
        expect(pressed(2)).toBe('true');
        expect(game.store.get(KEY)).toBe(stored);
        game.unreadable = false;
        await press(2);
        await press(2);
        expect(pinnedKeys()).toHaveLength(2);
        expect(pressed(1)).toBe('true');
    });

    test("a press carries only its own change over another tab's pins", async () => {
        build([listing(1), listing(2)]);
        await start();
        game.store.set(KEY, { [pinKey('/items/item1', 0, true)]: on() });
        await press(2);
        expect(pinnedKeys()).toHaveLength(2);
        expect(order()).toEqual([1, 2]);
        expect(pressed(1)).toBe('true');
        expect(await movesOnSecondPass()).toBe(0);
    });

    test('a pin is dropped only after this device has seen no such listing for seven days', async () => {
        build([listing(1)]);
        const now = Date.now();
        const gone = pinKey('/items/gone', 0, true);
        const unwatched = pinKey('/items/unwatched', 0, true);
        const pressedLately = pinKey('/items/lately', 0, true);
        const live = pinKey('/items/item1', 0, true);
        game.store.set(KEY, {
            [gone]: on(now - 20 * DAY),
            [unwatched]: on(now - 20 * DAY),
            [pressedLately]: on(now - 6 * DAY),
            [live]: on(now - 20 * DAY),
        });
        const eight = now - 8 * DAY;
        game.store.set(SEEN, { looked: now - DAY, absent: { [gone]: eight, [pressedLately]: eight, [live]: eight } });
        await start();
        expect(pinnedKeys().sort()).toEqual([live, pressedLately, unwatched].sort());
        expect(game.store.get(KEY)[gone]).toEqual({ pinned: false, at: expect.any(Number) });
        // The live one is no longer counted absent; the newly absent one starts its week now
        expect(Object.keys(game.store.get(SEEN).absent).sort()).toEqual([gone, pressedLately, unwatched].sort());
        expect(game.store.get(SEEN).absent[unwatched]).toBeGreaterThanOrEqual(now);
        // Nothing but a press or a drop writes the synced record
        const record = game.store.get(KEY);
        await heartbeat();
        expect(game.store.get(KEY)).toBe(record);
    });

    test('a device that was closed for days does not count them against a pin', async () => {
        build([listing(1)]);
        const now = Date.now();
        const key = pinKey('/items/sword', 0, true);
        game.store.set(KEY, { [key]: on(now - 20 * DAY) });
        // Saw none eight days ago and closed; another device may have listed and cancelled since
        game.store.set(SEEN, { looked: now - 8 * DAY, absent: { [key]: now - 8 * DAY } });
        await start();
        expect(pinnedKeys()).toEqual([key]);
        expect(game.store.get(SEEN).absent[key]).toBeGreaterThanOrEqual(now);
    });

    test('nothing is dropped while no listings are loaded', async () => {
        build([]);
        const stored = { [pinKey('/items/gone', 0, true)]: on(Date.now() - 30 * DAY) };
        game.store.set(KEY, stored);
        game.store.set(SEEN, {
            looked: Date.now(),
            absent: { [pinKey('/items/gone', 0, true)]: Date.now() - 30 * DAY },
        });
        await start();
        expect(game.store.get(KEY)).toBe(stored);
    });

    test('an unreadable or old-shape record is ignored, not fatal', async () => {
        build([listing(1), listing(2)]);
        for (const bad of ['x', [1], { a: 5, b: null, c: { pinned: 'yes', at: 1 } }]) {
            game.store.set(KEY, bad);
            await start();
            expect(pressed(1)).toBe('false');
            await press(2);
            expect(pressed(2)).toBe('true');
            listingPins.disable();
        }
    });

    test('a failed save keeps the pin and writes it with the next change', async () => {
        build([listing(1), listing(2)]);
        await start();
        game.failWrite = true;
        await press(2);
        expect(game.store.get(KEY)).toBeUndefined();
        game.failWrite = false;
        await heartbeat();
        expect(pressed(2)).toBe('true');
        expect(pinnedKeys()).toEqual([pinKey('/items/item2', 0, true)]);
    });

    test('a pull and another tab are picked up without a reload', async () => {
        build([listing(1), listing(2), listing(3)]);
        await start();
        game.store.set(KEY, { [pinKey('/items/item3', 0, true)]: on() });
        announceSyncPullApplied({ settings: [KEY] });
        await settle();
        expect(order()).toEqual([3, 1, 2]);

        game.store.set(KEY, { [pinKey('/items/item3', 0, true)]: off(Date.now() + 1) });
        for (const fn of game.writeListeners) fn({ storeName: 'settings', keys: [KEY], origin: 'remote' });
        await settle();
        expect(order()).toEqual([1, 2, 3]);
        expect(await movesOnSecondPass()).toBe(0);
    });

    test('a press beats a stored entry stamped by a clock that runs ahead', async () => {
        build([listing(1)]);
        const key = pinKey('/items/item1', 0, true);
        game.store.set(KEY, { [key]: on(Date.now() + DAY) });
        await start();
        await press(1);
        expect(pressed(1)).toBe('false');
        expect(game.store.get(KEY)[key].pinned).toBe(false);
    });

    test('a character switch during the first read leaves nothing behind', async () => {
        build([listing(1)]);
        let release;
        game.gate = new Promise((resolve) => (release = resolve));
        const starting = listingPins.initialize();
        listingPins.disable();
        game.characterId = '32030';
        release();
        await starting;
        await settle();
        expect(listingPins.isInitialized).toBe(false);
        expect(pin(1)).toBeNull();
        expect(game.writes).toBe(0);
    });

    test('a character switch while a write is on its way leaves the next character alone', async () => {
        build([listing(1), listing(2)]);
        await start();
        let release;
        game.writeGate = new Promise((resolve) => (release = resolve));
        await press(2);
        listingPins.disable();
        game.characterId = '32030';
        game.writeGate = null;
        await start();
        release();
        await settle();
        expect(listingPins.pins).toEqual({});
        expect(pressed(2)).toBe('false');
        expect(pinnedKeys()).toHaveLength(1);
        expect(game.store.has('marketListingPins_32030')).toBe(false);
    });

    test('a switch during the re-read after a failed first read adopts nothing', async () => {
        build([listing(1)]);
        game.store.set(KEY, { [pinKey('/items/item1', 0, true)]: on() });
        game.unreadable = true;
        await start();
        game.unreadable = false;
        let release;
        game.gate = new Promise((resolve) => (release = resolve));
        const reading = listingPins._syncSeen();
        listingPins.disable();
        release();
        await reading;
        expect(listingPins.pins).toEqual({});
        expect(game.writes).toBe(0);
    });

    test('a cancel after a long quiet starts the week then, so the relist is still pinned', async () => {
        build([listing(1), listing(2, 'sword')]);
        await start();
        await press(2);
        const key = pinKey('/items/sword', 0, true);
        game.store.set(KEY, { [key]: on(Date.now() - 9 * DAY) });
        announceSyncPullApplied({ settings: [KEY] });
        game.listings = [listing(1)];
        await heartbeat();
        expect(pinnedKeys()).toEqual([key]);
    });

    test('pins are per character', async () => {
        build([listing(1), listing(2)]);
        await start();
        await press(2);
        listingPins.disable();
        game.characterId = '32030';
        await start();
        expect(pressed(2)).toBe('false');
    });
});

describe('the synced record', () => {
    test('is merged per key, newest press first, a tie keeping the pin', () => {
        const now = Date.now();
        expect(mergeForKey('settings', KEY).label).toBe('Listing pins');
        expect(mergeListingPins({ k: on(now - 5), x: on(now) }, { k: off(now - 1), y: on(now) })).toEqual({
            k: off(now - 1),
            x: on(now),
            y: on(now),
        });
        expect(mergeListingPins({ k: off(now) }, { k: on(now - 1) }).k).toEqual(off(now));
        expect(mergeListingPins({ k: on(now) }, { k: off(now) }).k.pinned).toBe(true);
        expect(mergeListingPins({ k: off(now) }, { k: on(now) }).k.pinned).toBe(true);
        expect(mergeListingPins({ k: off(now - 31 * DAY) }, undefined)).toEqual({});
        expect(mergeListingPins(null, 'junk')).toEqual({});
    });

    test('is taken live by a pull, and the sightings stay on this device', () => {
        expect(isLiveSafeKey('settings', KEY)).toBe(true);
        expect(payloadCarriesKey('settings', KEY)).toBe(true);
        expect(payloadCarriesKey('settings', SEEN)).toBe(false);
    });
});

describe('after a pin changes', () => {
    test('unpinning a row that stands where the game draws it still applies the dragged order', async () => {
        build([listing(1), listing(2), listing(3)]);
        game.store.set('marketListingDragOrder_30404', ['2', '1', '3']);
        await start({ drag: true });
        await press(1);
        expect(order()).toEqual([1, 2, 3]);
        await press(1);
        expect(order()).toEqual([2, 1, 3]);
        expect(await movesOnSecondPass()).toBe(0);
    });

    test('unpinning beside a row the game keys cannot name does not leave the row on top', async () => {
        build([listing(1), listing(2), listing(3)]);
        table.querySelector('tbody').appendChild(rowFor(99));
        await start();
        await press(3);
        expect(order()).toEqual([3, 1, 2, 99]);
        await press(3);
        expect(order()).toEqual([1, 2, 3, 99]);
    });

    test('pinning a collectable row already in place ranks it first among the pinned', async () => {
        build([listing(1), listing(2), listing(3)], { 2: { collect: true } });
        await start({ collect: true });
        await press(1);
        expect(order()).toEqual([1, 2, 3]);
        await press(2);
        expect(order()).toEqual([2, 1, 3]);
        expect(await movesOnSecondPass()).toBe(0);
    });

    test('the pressed pin keeps the focus', async () => {
        build([listing(1), listing(2)]);
        await start();
        const button = pin(2);
        button.focus();
        const focus = vi.spyOn(button, 'focus');
        await press(2);
        expect(focus).toHaveBeenCalled();
    });
});

describe('setting off and on', () => {
    test('off removes every button, style and mark and restores the order; on brings them back', async () => {
        build([listing(1), listing(2)]);
        await start();
        await press(2);
        listingPins.disable();
        await settle();
        expect(order()).toEqual([1, 2]);
        expect(document.querySelector('.mwi-listing-pin')).toBeNull();
        expect(document.querySelector('[data-mwi-listing-pinned]')).toBeNull();
        expect(document.getElementById('mwi-listing-pin-styles')).toBeNull();
        expect(game.handlers.market_listings_updated.size).toBe(0);

        await start();
        expect(order()).toEqual([2, 1]);
        expect(table.querySelectorAll('.mwi-listing-pin')).toHaveLength(2);
    });
});
