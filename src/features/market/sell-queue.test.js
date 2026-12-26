/** @vitest-environment happy-dom */
/**
 * Sell Queue — the hovered-item tracking it does through the shared tooltip
 * observer, and the Shift+RightClick that reads it. Tab injection and
 * marketplace navigation are not exercised here.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const observerState = vi.hoisted(() => ({ handler: null }));
const tabsState = vi.hoisted(() => ({
    /** What `visibleTabsContainer` reports; null keeps addToQueue away from the marketplace */
    container: null,
    /** Every `handleMarketplaceCleanup` handed to the cleanup watchdog, and its unregister */
    cleanups: [],
    unregisters: [],
}));
/** The `*` websocket subscriber the queue installs for its first item */
const socketState = vi.hoisted(() => ({ handler: null }));
/** Handlers the queue registers for the character-switch lifecycle, by event */
const switchState = vi.hoisted(() => ({ handlers: new Map() }));
const dataManagerMock = vi.hoisted(() => ({
    getInitClientData: () => ({
        itemDetailMap: {
            '/items/cheese': { name: 'Cheese', isTradable: true },
            '/items/wine': { name: 'Wine', isTradable: true },
        },
    }),
    // Nothing in the bag by default: addToQueue returns before touching the marketplace
    inventory: [],
    getInventory: () => dataManagerMock.inventory,
    // `itemHrid:enhancementLevel` keys locked for the lock-gating tests; empty by default,
    // which matches a server that has not shipped item marks
    lockedKeys: new Set(),
    isItemLocked: (itemHrid, enhancementLevel = 0) => dataManagerMock.lockedKeys.has(`${itemHrid}:${enhancementLevel}`),
    on: (event, handler) => {
        const held = switchState.handlers.get(event) || [];
        held.push(handler);
        switchState.handlers.set(event, held);
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (_event, handler) => {
            socketState.handler = handler;
        },
        off: () => {
            socketState.handler = null;
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            observerState.handler = callback;
            return () => {};
        },
    },
}));
/**
 * The reservation ledger, doubled. The queue is the one consumer that RELEASES
 * stock: an item on its way out of the bag is not a crafting material, and what
 * is asserted here is that the whole held count is held back while it is
 * queued, and given back when the queue goes.
 */
const ledger = vi.hoisted(() => ({
    reserved: [],
    released: [],
    reserveCalls: 0,
    // Delays the Nth `reserve()` call (1-indexed) by this many ms; used to force a
    // stale claim's own write to resolve AFTER a later, surviving claim's write has
    // already landed — the exact ordering the reconcile-not-release fix is for.
    delayReserveCallNumber: 0,
    delayReserveMs: 0,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    reserve: async (ownerId, lines) => {
        ledger.reserveCalls += 1;
        if (ledger.reserveCalls === ledger.delayReserveCallNumber) {
            await new Promise((resolve) => setTimeout(resolve, ledger.delayReserveMs));
        }
        ledger.reserved.push({ ownerId, lines });
        return true;
    },
    release: async (ownerId) => {
        ledger.released.push(ownerId);
        return true;
    },
}));

vi.mock('../../utils/marketplace-tabs.js', () => ({
    // Shaped like the real tab: the sold-out sweep finds a tab by its
    // `data-item-hrid` and writes the badge into the badge span
    createMaterialTab: vi.fn((material) => {
        const tab = document.createElement('div');
        tab.setAttribute('data-item-hrid', material.itemHrid);
        // The marker the real `removeMaterialTabs` sweeps by
        tab.setAttribute('data-mwi-custom-tab', 'true');
        const badge = document.createElement('span');
        badge.className = 'TabsComponent_badge__1Ei-x';
        tab.appendChild(badge);
        return tab;
    }),
    // Sweeps the same marker the real one does, so a teardown's DOM clearing is
    // observable here rather than asserted only as a call
    removeMaterialTabs: vi.fn(() => {
        document.querySelectorAll('[data-mwi-custom-tab="true"]').forEach((tab) => tab.remove());
    }),
    setupMarketplaceCleanupObserver: vi.fn((onCleanup) => {
        tabsState.cleanups.push(onCleanup);
        const unregister = vi.fn();
        tabsState.unregisters.push(unregister);
        return unregister;
    }),
    navigateToMarketplace: vi.fn(),
    visibleTabsContainer: () => tabsState.container,
    // Real ordering isn't what these tests are about; just place the tab like
    // the plain append used to.
    insertTabInOrder: vi.fn((container, tab) => container?.appendChild(tab)),
}));

const { default: sellQueue, navigationBlocked } = await import('./sell-queue.js');
const { default: tooltipObserver } = await import('../../core/tooltip-observer.js');

/**
 * @param {string} innerHTML
 * @returns {HTMLElement}
 */
function popper(innerHTML) {
    const el = document.createElement('div');
    el.className = 'MuiTooltip-popper';
    el.innerHTML = innerHTML;
    document.body.appendChild(el);
    return el;
}

/**
 * Shift+RightClick an inventory slot; whether it was taken says whether an
 * item was being tracked
 * @returns {boolean} The event's defaultPrevented
 */
function shiftRightClickInventory(icon = null) {
    const inventory = document.createElement('div');
    inventory.className = 'Inventory_items__1';
    const slot = document.createElement('div');
    // A tile as the game draws it; with no icon here the queue goes by the tooltip
    slot.className = 'Item_itemContainer__x7kH1';
    if (icon) slot.innerHTML = `<svg><use href="/static/media/items_sprite.abc.svg#${icon}"></use></svg>`;
    inventory.appendChild(slot);
    document.body.appendChild(inventory);
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true });
    slot.dispatchEvent(event);
    return event.defaultPrevented;
}

beforeEach(() => {
    document.body.innerHTML = '';
    tabsState.container = null;
    tabsState.cleanups.length = 0;
    tabsState.unregisters.length = 0;
    dataManagerMock.inventory = [];
    dataManagerMock.lockedKeys.clear();
    socketState.handler = null;
    sellQueue.initialize();
});

afterEach(() => {
    sellQueue.cleanup();
    tooltipObserver.disable();
});

describe('hovered item tracking through the tooltip observer', () => {
    test('subscribes to the shared observer', () => {
        expect(tooltipObserver.subscribers.has('SellQueue-Tooltip')).toBe(true);
    });

    test('an item named by its link is queued on Shift+RightClick', () => {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        expect(shiftRightClickInventory()).toBe(true);
    });

    test('an item named by its sprite is queued on Shift+RightClick', () => {
        observerState.handler(popper('<svg><use href="/static/media/items_sprite.abc.svg#cheese"></use></svg>'));
        expect(shiftRightClickInventory()).toBe(true);
    });

    test('an item named only in the tooltip text is slugged to its hrid', () => {
        observerState.handler(popper('<div class="ItemTooltipText_name__2JAHA"><span>Cheese</span></div>'));
        expect(shiftRightClickInventory()).toBe(true);
    });

    test('a tooltip without an item clears the tracked one', () => {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        observerState.handler(popper('<div>Just text</div>'));
        expect(shiftRightClickInventory()).toBe(false);
    });

    test('the clicked tile decides, not the last tooltip', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 5 },
            { itemHrid: '/items/wine', itemLocationHrid: '/item_locations/inventory', count: 3 },
        ];
        tabsState.container = document.createElement('div');
        tabsState.container.innerHTML = '<button>Market Listings</button><button>My Listings</button>';
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        ledger.reserved.length = 0;
        shiftRightClickInventory('wine');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(ledger.reserved.at(-1).lines).toEqual([{ itemHrid: '/items/wine', enhancementLevel: 0, count: 3 }]);
    });

    test('a click in the inventory that is not on an item queues nothing', () => {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        const inventory = document.createElement('div');
        inventory.className = 'Inventory_items__1';
        document.body.appendChild(inventory);
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true });
        inventory.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
    });

    test('cleanup unsubscribes', () => {
        sellQueue.cleanup();
        expect(tooltipObserver.subscribers.has('SellQueue-Tooltip')).toBe(false);
    });
});

describe('the auto-advance waits for the player', () => {
    /**
     * A document stub: the queue's gate only asks two things of it.
     * @param {Object} over - What this document has open / focused
     * @returns {Document} Enough of one
     */
    const doc = ({ modal = false, activeElement = null } = {}) => ({
        querySelector: (selector) => (modal && selector.includes('Modal_modalContainer') ? {} : null),
        activeElement,
    });

    test('an open modal blocks it', () => {
        // The advance is driven by a websocket message, so it can land in the
        // middle of the player pricing something else entirely
        expect(navigationBlocked(doc({ modal: true }))).toBe(true);
    });

    test('a focused text or number field blocks it', () => {
        expect(navigationBlocked(doc({ activeElement: { tagName: 'INPUT', getAttribute: () => 'number' } }))).toBe(
            true
        );
        expect(navigationBlocked(doc({ activeElement: { tagName: 'INPUT', getAttribute: () => null } }))).toBe(true);
        expect(navigationBlocked(doc({ activeElement: { tagName: 'TEXTAREA', getAttribute: () => null } }))).toBe(true);
        expect(navigationBlocked(doc({ activeElement: { tagName: 'DIV', isContentEditable: true } }))).toBe(true);
    });

    test('an ordinary page is not blocked', () => {
        expect(navigationBlocked(doc())).toBe(false);
        expect(navigationBlocked(doc({ activeElement: { tagName: 'BODY', getAttribute: () => null } }))).toBe(false);
        expect(navigationBlocked(doc({ activeElement: { tagName: 'BUTTON', getAttribute: () => null } }))).toBe(false);
        expect(navigationBlocked(doc({ activeElement: { tagName: 'INPUT', getAttribute: () => 'checkbox' } }))).toBe(
            false
        );
    });
});

/**
 * The queue's cleanup watchdog is registered on the first queued item and torn
 * down when the marketplace closes. It used to be registered again on the next
 * first item without the previous one ever being stopped.
 */
describe('the marketplace cleanup watchdog', () => {
    /** A marketplace tab strip the queue accepts as "already in the market" */
    function marketplaceStrip() {
        const container = document.createElement('div');
        const myListings = document.createElement('button');
        myListings.textContent = 'My Listings';
        const marketListings = document.createElement('button');
        marketListings.textContent = 'Market Listings';
        container.append(myListings, marketListings);
        document.body.appendChild(container);
        return container;
    }

    /** Track a hovered Cheese and Shift+RightClick it into the queue */
    function queueCheese() {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
    }

    beforeEach(() => {
        tabsState.container = marketplaceStrip();
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
        ];
    });

    test('one watch is registered for the first queued item', () => {
        queueCheese();
        expect(tabsState.cleanups.length).toBe(1);
    });

    test('a queue cycle after the marketplace closed does not leave the previous watch running', () => {
        queueCheese();
        // The watchdog notices the player navigated away, and tears the session down
        tabsState.cleanups[0]();

        // Queueing again starts a fresh session — and the old watch must be gone,
        // not left polling the same module-level tab array this one refills
        queueCheese();

        expect(tabsState.cleanups.length).toBe(2);
        expect(tabsState.unregisters[0]).toHaveBeenCalled();
    });

    test('a queue that sold out and is started again does not leave the first watch running', () => {
        queueCheese();
        const first = tabsState.unregisters.length - 1;
        // Everything sells: the sold-out sweep empties the queue without a teardown
        dataManagerMock.inventory = [];
        socketState.handler({ type: 'items_updated' });
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 3 },
        ];
        queueCheese();

        expect(tabsState.unregisters).toHaveLength(first + 2);
        expect(tabsState.unregisters[first]).toHaveBeenCalledTimes(1);
        expect(tabsState.unregisters[first + 1]).not.toHaveBeenCalled();
    });

    test('disabling the feature leaves no watch behind', () => {
        queueCheese();
        sellQueue.cleanup();
        expect(tabsState.unregisters.every((unregister) => unregister.mock.calls.length > 0)).toBe(true);
    });
});

describe('what the queue holds back from every other plan', () => {
    /** A marketplace tab strip the queue accepts as "already in the market" */
    function marketplaceStrip() {
        const container = document.createElement('div');
        const myListings = document.createElement('button');
        myListings.textContent = 'My Listings';
        const marketListings = document.createElement('button');
        marketListings.textContent = 'Market Listings';
        container.append(myListings, marketListings);
        document.body.appendChild(container);
        return container;
    }

    beforeEach(() => {
        ledger.reserved = [];
        ledger.released = [];
        ledger.reserveCalls = 0;
        ledger.delayReserveCallNumber = 0;
        ledger.delayReserveMs = 0;
        tabsState.container = marketplaceStrip();
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
        ];
    });

    test('queueing an item claims every plain copy of it in the bag', async () => {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await Promise.resolve();
        await Promise.resolve();

        expect(ledger.reserved.at(-1)).toEqual({
            ownerId: 'sellQueue',
            lines: [{ itemHrid: '/items/cheese', enhancementLevel: 0, count: 12 }],
        });
    });

    /*
     * The queue only ever navigates to `(hrid, 0)`, so an enhanced copy is not
     * stock it can sell — claiming it would hold back a crafting material for a
     * sale that will never happen.
     */
    test('enhanced copies of a queued item are not claimed', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
            {
                itemHrid: '/items/cheese',
                itemLocationHrid: '/item_locations/inventory',
                enhancementLevel: 5,
                count: 3,
            },
        ];

        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await Promise.resolve();
        await Promise.resolve();

        expect(ledger.reserved.at(-1)).toEqual({
            ownerId: 'sellQueue',
            lines: [{ itemHrid: '/items/cheese', enhancementLevel: 0, count: 12 }],
        });
    });

    test('leaving the marketplace empties the queue and gives the stock back', async () => {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await Promise.resolve();
        await Promise.resolve();

        tabsState.cleanups.at(-1)();
        expect(ledger.released).toContain('sellQueue');
    });

    test('a marketplace that never opens gives back what a second item claimed meanwhile', async () => {
        vi.useFakeTimers();
        const nav = document.createElement('div');
        try {
            dataManagerMock.inventory = [
                { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
                { itemHrid: '/items/wine', itemLocationHrid: '/item_locations/inventory', count: 6 },
            ];
            tabsState.container = null;
            nav.className = 'NavigationBar_nav__3uuUl';
            nav.innerHTML = '<svg aria-label="navigationBar.marketplace"></svg>';
            document.body.appendChild(nav);

            observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
            shiftRightClickInventory();
            observerState.handler(popper('<a href="/items/wine">Wine</a>'));
            shiftRightClickInventory();
            await vi.advanceTimersByTimeAsync(1000);
            expect(ledger.reserved.at(-1).lines).toHaveLength(2);
            expect(ledger.released).toHaveLength(0);

            // The wait for the marketplace tabs runs out
            await vi.advanceTimersByTimeAsync(6000);
            expect(ledger.released).toContain('sellQueue');
        } finally {
            nav.remove();
            vi.useRealTimers();
        }
    });

    /*
     * `addToQueue` awaits the reservation write (and, on a cold start, the
     * marketplace opening) while the queue it is building is module state
     * anybody can tear down. Resuming blind acted on a session that is gone.
     */
    test('a teardown mid-claim abandons the add rather than acting on a dead session', async () => {
        const { navigateToMarketplace } = await import('../../utils/marketplace-tabs.js');
        navigateToMarketplace.mockClear();

        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        // The player leaves the marketplace while the claim is still in flight
        tabsState.cleanups.at(-1)();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // No yanking the panel back to an item nobody is queueing any more
        expect(navigateToMarketplace).not.toHaveBeenCalled();
        // And the claim that landed after the teardown's release is given back,
        // rather than holding stock for a queue that no longer exists
        expect(ledger.released.filter((owner) => owner === 'sellQueue').length).toBeGreaterThan(1);
    });
});

/*
 * The queue sells plain copies and nothing else, so every count it shows or
 * acts on is the level-0 one. Counting all levels stranded it: a player holding
 * 1 plain and 5 enhanced sold the plain copy, the count stayed at 5, and the
 * tab never retired.
 */
describe('the tab badge and the sold-out check count plain copies only', () => {
    /** A marketplace tab strip the queue accepts as "already in the market" */
    function marketplaceStrip() {
        const container = document.createElement('div');
        const myListings = document.createElement('button');
        myListings.textContent = 'My Listings';
        const marketListings = document.createElement('button');
        marketListings.textContent = 'Market Listings';
        container.append(myListings, marketListings);
        document.body.appendChild(container);
        return container;
    }

    /** Queue the hovered item and let addToQueue's awaits settle. */
    async function queueCheese() {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await Promise.resolve();
        await Promise.resolve();
    }

    beforeEach(() => {
        ledger.reserved = [];
        ledger.released = [];
        ledger.reserveCalls = 0;
        ledger.delayReserveCallNumber = 0;
        ledger.delayReserveMs = 0;
        tabsState.container = marketplaceStrip();
    });

    test('the badge shows the plain count, not the plain and enhanced together', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 1 },
            {
                itemHrid: '/items/cheese',
                itemLocationHrid: '/item_locations/inventory',
                enhancementLevel: 5,
                count: 5,
            },
        ];

        await queueCheese();

        const badge = document.querySelector('[data-item-hrid="/items/cheese"] [class*="TabsComponent_badge"]');
        expect(badge.innerHTML).toContain('In bag: 1');
        expect(badge.innerHTML).not.toContain('In bag: 6');
    });

    test('the tab retires once the plain copies are gone, enhanced ones notwithstanding', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 1 },
            {
                itemHrid: '/items/cheese',
                itemLocationHrid: '/item_locations/inventory',
                enhancementLevel: 5,
                count: 5,
            },
        ];

        await queueCheese();
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).not.toBeNull();

        // The plain copy sells; the +5 stays in the bag
        dataManagerMock.inventory = [
            {
                itemHrid: '/items/cheese',
                itemLocationHrid: '/item_locations/inventory',
                enhancementLevel: 5,
                count: 5,
            },
        ];
        socketState.handler({ type: 'items_updated' });

        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
    });

    test('an item with only enhanced copies is not queued at all', async () => {
        dataManagerMock.inventory = [
            {
                itemHrid: '/items/cheese',
                itemLocationHrid: '/item_locations/inventory',
                enhancementLevel: 5,
                count: 5,
            },
        ];

        await queueCheese();

        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        expect(ledger.reserved).toHaveLength(0);
    });

    test('a Locked item is never queued, even Shift+RightClicked', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
        ];
        dataManagerMock.lockedKeys.add('/items/cheese:0');

        await queueCheese();

        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        expect(ledger.reserved).toHaveLength(0);
    });

    test('an item locked while the marketplace is opening is not queued', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
        ];
        // Start outside the marketplace, so the first item waits for it to open. The
        // lock lands during that wait, before the inventory listener is installed.
        tabsState.container = null;
        const nav = document.createElement('div');
        nav.className = 'NavigationBar_nav__3uuUl';
        nav.innerHTML = '<svg aria-label="navigationBar.marketplace"></svg>';
        nav.addEventListener('click', () => {
            tabsState.container = marketplaceStrip();
            dataManagerMock.lockedKeys.add('/items/cheese:0');
        });
        document.body.appendChild(nav);

        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await new Promise((resolve) => setTimeout(resolve, 260));

        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        expect(ledger.reserved.filter((claim) => claim.lines?.length)).toHaveLength(0);
        nav.remove();
    });

    test('a lock on the first item during the wait does not override navigation to a second item added meanwhile', async () => {
        const { navigateToMarketplace } = await import('../../utils/marketplace-tabs.js');
        navigateToMarketplace.mockClear();
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
            { itemHrid: '/items/wine', itemLocationHrid: '/item_locations/inventory', count: 6 },
        ];
        // Cheese starts the queue and waits for the marketplace to open, same as the
        // test above. While it waits, Wine is Shift+RightClicked in too (the non-first
        // path, which claims and navigates for itself immediately) — and it is Cheese,
        // not Wine, that turns out to be locked once the wait resolves.
        tabsState.container = null;
        const nav = document.createElement('div');
        nav.className = 'NavigationBar_nav__3uuUl';
        nav.innerHTML = '<svg aria-label="navigationBar.marketplace"></svg>';
        nav.addEventListener('click', () => {
            tabsState.container = marketplaceStrip();
            dataManagerMock.lockedKeys.add('/items/cheese:0');
            observerState.handler(popper('<a href="/items/wine">Wine</a>'));
            shiftRightClickInventory();
        });
        document.body.appendChild(nav);

        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await new Promise((resolve) => setTimeout(resolve, 260));

        // Cheese is gone — locked — but Wine survived and kept its tab and claim
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        expect(document.querySelector('[data-item-hrid="/items/wine"]')).not.toBeNull();
        expect(ledger.reserved.at(-1).lines).toEqual([{ itemHrid: '/items/wine', enhancementLevel: 0, count: 6 }]);
        // Whatever navigated last, it must not be the locked, now-removed Cheese —
        // overriding Wine's own navigation with the item that got pruned is the bug
        const lastNav = navigateToMarketplace.mock.calls.at(-1);
        expect(lastNav?.[0]).toBe('/items/wine');
        nav.remove();
    });

    /*
     * Every entry becomes locked while a concurrent add (Wine, added during Cheese's
     * marketplace-open wait) has already run its own claimQueue()/injectTabs() for
     * itself. Hard to pin down exactly where Wine's own in-flight work lands relative
     * to Cheese's pruning loop — both are real microtask races this harness cannot
     * fully order — so this asserts the invariant the fix is actually for: nothing is
     * left reserved or tabbed once the loop decides the whole queue is unsellable,
     * whatever interleaving actually occurred.
     */
    test('every entry locking mid-wait reconciles away a concurrent add too, not just its own', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
            { itemHrid: '/items/wine', itemLocationHrid: '/item_locations/inventory', count: 6 },
        ];
        tabsState.container = null;
        const nav = document.createElement('div');
        nav.className = 'NavigationBar_nav__3uuUl';
        nav.innerHTML = '<svg aria-label="navigationBar.marketplace"></svg>';
        nav.addEventListener('click', () => {
            tabsState.container = marketplaceStrip();
            // Both entries turn out to be locked, not just Cheese's own
            dataManagerMock.lockedKeys.add('/items/cheese:0');
            dataManagerMock.lockedKeys.add('/items/wine:0');
            observerState.handler(popper('<a href="/items/wine">Wine</a>'));
            shiftRightClickInventory();
        });
        document.body.appendChild(nav);

        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await new Promise((resolve) => setTimeout(resolve, 260));

        // Nothing survives — neither tab is left behind, whichever call injected it
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        expect(document.querySelector('[data-item-hrid="/items/wine"]')).toBeNull();
        // And the reservation is given back — whether Wine's own claim released
        // itself (its era went stale) or Cheese's reconciliation released it, nothing
        // is left holding stock out of every crafting plan for something unsellable
        expect(ledger.released).toContain('sellQueue');
        nav.remove();
    });

    /*
     * Codex review on PR #196, deferred and now fixed: when the lock-filter loop
     * prunes only SOME entries (Cheese, locked) and something survives (Wine),
     * the loop bumps `generation` and this call goes on to restate its own claim
     * for the survivor. Wine's own earlier, non-first-item `claimQueue()` — already
     * in flight before the loop ran — is now stale under the bumped generation.
     * If that stale claim's `reserve()` resolves AFTER Cheese's replacement claim
     * has already landed, an unconditional release on the stale branch would wipe
     * out the still-valid, just-landed claim for a queue that is still standing.
     * Forcing that exact ordering here (Wine's own reserve is the delayed one)
     * is what distinguishes the fix from the bug: the old code released
     * `sellQueue` outright; the fix reconciles instead, because the queue was
     * never actually empty.
     */
    test('a stale claim whose write lands after a surviving replacement claim reconciles, not releases', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
            { itemHrid: '/items/wine', itemLocationHrid: '/item_locations/inventory', count: 6 },
        ];
        tabsState.container = null;
        // Wine's own claimQueue() issues the first reserve() call, nested inside
        // Cheese's still-unresolved openMarketplacePage(); delay exactly that call
        // so it resolves after Cheese's own post-lock-filter reserve() (the second
        // call) has already landed.
        ledger.delayReserveCallNumber = 1;
        ledger.delayReserveMs = 220;

        const nav = document.createElement('div');
        nav.className = 'NavigationBar_nav__3uuUl';
        nav.innerHTML = '<svg aria-label="navigationBar.marketplace"></svg>';
        nav.addEventListener('click', () => {
            tabsState.container = marketplaceStrip();
            // Only Cheese turns out to be locked — Wine survives
            dataManagerMock.lockedKeys.add('/items/cheese:0');
            observerState.handler(popper('<a href="/items/wine">Wine</a>'));
            shiftRightClickInventory();
        });
        document.body.appendChild(nav);

        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        // Long enough for Cheese's own 200ms wait, the lock-filter loop, its own
        // reserve() landing, AND Wine's delayed 220ms reserve() resolving after it
        await new Promise((resolve) => setTimeout(resolve, 500));

        // Wine survived the loop and is still queued and tabbed
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        expect(document.querySelector('[data-item-hrid="/items/wine"]')).not.toBeNull();
        // The whole point: nothing released the shared owner out from under a
        // queue that never went empty — the old code did, right here
        expect(ledger.released).not.toContain('sellQueue');
        // And the ledger's last word on it is a claim for exactly what survived
        expect(ledger.reserved.at(-1).lines).toEqual([{ itemHrid: '/items/wine', enhancementLevel: 0, count: 6 }]);
        nav.remove();
    });

    test('an item locked after it is already queued is dropped and its claim given back', async () => {
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
        ];

        await queueCheese();
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).not.toBeNull();
        expect(ledger.reserved.at(-1).lines).toEqual([{ itemHrid: '/items/cheese', enhancementLevel: 0, count: 12 }]);

        // The player locks it mid-run. The count in the bag has not changed — the
        // sold-out check alone would never remove this tab — but item_marks_updated
        // reaches the same wildcard listener updateTabsOnInventoryChange listens on.
        dataManagerMock.lockedKeys.add('/items/cheese:0');
        socketState.handler({ type: 'item_marks_updated' });

        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        // The claim over the now-unsellable stock is re-stated as empty (the queue's
        // own release mechanism — see claimQueue), not left holding that stock out of
        // every crafting plan for something that can never sell
        expect(ledger.reserved.at(-1).lines).toEqual([]);
    });
});

/*
 * The queue is module state — the entries, the injected tabs and the claim it
 * publishes into the shared reservation ledger. Nothing announced a character
 * switch to it, so a queue built on one character survived onto the next: the
 * arriving character's panel showed the departing one's items, and the
 * departing one's claim held the arriving one's stock back from every plan.
 */
describe('a character switch takes the queue with it', () => {
    /** A marketplace tab strip the queue accepts as "already in the market" */
    function marketplaceStrip() {
        const container = document.createElement('div');
        const myListings = document.createElement('button');
        myListings.textContent = 'My Listings';
        const marketListings = document.createElement('button');
        marketListings.textContent = 'Market Listings';
        container.append(myListings, marketListings);
        document.body.appendChild(container);
        return container;
    }

    /** Fire every `character_switching` listener the queue registered. */
    function switchCharacter() {
        return Promise.all((switchState.handlers.get('character_switching') || []).map((handler) => handler()));
    }

    beforeEach(() => {
        ledger.reserved = [];
        ledger.released = [];
        ledger.reserveCalls = 0;
        ledger.delayReserveCallNumber = 0;
        ledger.delayReserveMs = 0;
        tabsState.container = marketplaceStrip();
        dataManagerMock.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 12 },
        ];
    });

    test('the switch clears the queue, its tabs, and the departing claim', async () => {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        await Promise.resolve();
        await Promise.resolve();
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).not.toBeNull();

        await switchCharacter();

        // The arriving character's panel must not show the departing one's queue
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).toBeNull();
        // …and the departing character's stock is given back rather than left
        // spoken for until the ledger's seven-day sweep
        expect(ledger.released).toContain('sellQueue');
    });

    test('the switch is announced before the reservation ledger moves', () => {
        // `character_switching` and not `character_switched`: the release has to
        // run while `getCurrentCharacterId()` is still the departing character,
        // or it deletes an owner from the ARRIVING character's ledger and leaves
        // the departing one's claim standing
        expect(switchState.handlers.has('character_switching')).toBe(true);
    });

    test('a claim in flight across a switch does not land under the arriving character', async () => {
        const { navigateToMarketplace } = await import('../../utils/marketplace-tabs.js');
        navigateToMarketplace.mockClear();

        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        // The switch happens while `addToQueue`'s claim is still awaiting
        await switchCharacter();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // The panel is not yanked to an item the arriving character never queued
        expect(navigateToMarketplace).not.toHaveBeenCalled();
        // And the claim that landed after the switch's release is given straight
        // back, so it cannot sit on the arriving character's bag
        expect(ledger.released.filter((owner) => owner === 'sellQueue').length).toBeGreaterThan(1);
    });

    test('the sold-out sweep restating the claim does not land it under the arriving character', async () => {
        observerState.handler(popper('<a href="/items/cheese">Cheese</a>'));
        shiftRightClickInventory();
        for (let i = 0; i < 4; i++) await Promise.resolve();
        expect(document.querySelector('[data-item-hrid="/items/cheese"]')).not.toBeNull();

        ledger.reserved = [];
        ledger.released = [];
        ledger.reserveCalls = 0;
        ledger.delayReserveCallNumber = 0;
        ledger.delayReserveMs = 0;

        // A websocket message a beat before the switch: the sweep restates the
        // claim, and that write is still in flight when the teardown releases
        socketState.handler({ type: 'items_updated' });
        await switchCharacter();
        for (let i = 0; i < 4; i++) await Promise.resolve();

        // The teardown's own release, plus the in-flight claim giving itself
        // back rather than sitting on the ARRIVING character's bag until the
        // ledger's seven-day sweep
        expect(ledger.released.filter((owner) => owner === 'sellQueue').length).toBeGreaterThan(1);
    });
});
