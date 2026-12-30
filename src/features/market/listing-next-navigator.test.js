/** @vitest-environment happy-dom */

/**
 * Listing Next Navigator — the Next/Back button that replaces the native per-item Refresh while
 * a My Listings cycling session is running.
 *
 * The real listing-refresh-navigator is used rather than a stub, because the pair only works if
 * the session shape both sides agree on is the real one. Only the navigation helpers are mocked.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { NAV_ROW_WRAP_STYLE_ID, OUR_NAV_ROW_ITEMS } from '../../utils/market-nav-row.js';

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    backToListings: vi.fn(),
    itemDetailMap: {
        '/items/plank': { name: 'Plank' },
        '/items/sword': { name: 'Sword' },
        '/items/badge': { name: 'Badge' },
    },
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: mocks.itemDetailMap }),
        getItemDetails: (itemHrid) => mocks.itemDetailMap[itemHrid] || null,
    },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: Object.assign(mocks.navigate, { canOpen: (hrid) => hrid !== '/items/badge' }),
    navigateToMyListings: mocks.backToListings,
}));

const { default: refreshNavigator } = await import('./listing-refresh-navigator.js');
const { default: nextNavigator } = await import('./listing-next-navigator.js');

const LISTINGS = [
    { hrid: '/items/plank', level: 0, id: 'a' },
    { hrid: '/items/sword', level: 5, id: 'b' },
];

/** Draw the My Listings table and start a session on its first row. */
function startSession() {
    document.body.innerHTML = `
        <div class="MarketplacePanel_listingCount__abc"><button>Upgrade Capacity</button></div>
        <table class="MarketplacePanel_myListingsTable__xyz"><tbody></tbody></table>
    `;
    const tbody = document.querySelector('tbody');
    for (const row of LISTINGS) {
        const tr = document.createElement('tr');
        tr.dataset.itemHrid = row.hrid;
        tr.dataset.enhancementLevel = String(row.level);
        tr.dataset.listingId = row.id;
        tbody.appendChild(tr);
    }
    refreshNavigator.initialize();
    Array.from(document.querySelectorAll('button'))
        .find((b) => b.textContent === 'Refresh')
        .click();
}

/**
 * Draw an order-book page for one item, the way the game does.
 * @param {string} spriteId - Icon sprite id, e.g. 'plank' (identity is read from the sprite)
 * @param {number} [enhancementLevel] - Level badge to draw, omitted when 0
 */
function drawOrderBook(spriteId, enhancementLevel = 0) {
    const badge = enhancementLevel ? `<div class="Item_enhancementLevel__x">+${enhancementLevel}</div>` : '';
    document.body.innerHTML = `
        <div class="MarketplacePanel_currentItem__3ercC">
            <svg><use href="/static/media/items_sprite.svg#${spriteId}"></use></svg>
            ${badge}
        </div>
        <div class="MarketplacePanel_marketNavButtonContainer__q">
            <button id="native-refresh">Refresh</button>
        </div>
    `;
}

/** @returns {HTMLButtonElement|null} The injected Next / Back button */
function nextButton() {
    return document.querySelector('#mwi-listing-next-btn');
}

/** @returns {HTMLButtonElement|null} The game's own per-item Refresh button */
function nativeRefresh() {
    return document.querySelector('#native-refresh');
}

beforeEach(() => {
    startSession();
    nextNavigator.initialize();
    // Starting the session navigates to the first listing; the assertions here are about what
    // happens after that.
    mocks.navigate.mockClear();
    mocks.backToListings.mockClear();
});

afterEach(() => {
    nextNavigator.cleanup();
    refreshNavigator.cleanup();
    document.body.innerHTML = '';
});

describe('while the open item is the session’s current listing', () => {
    beforeEach(() => {
        drawOrderBook('plank');
        nextNavigator._update();
    });

    test('a Next button labelled with the position appears', () => {
        expect(nextButton().textContent).toBe('Next (1/2)');
    });

    test('the redundant native Refresh button is hidden', () => {
        expect(nativeRefresh().style.display).toBe('none');
    });

    test('nothing navigates until the button is clicked', () => {
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(mocks.backToListings).not.toHaveBeenCalled();
    });

    test('one click advances exactly one listing', () => {
        nextButton().click();

        expect(mocks.navigate).toHaveBeenCalledTimes(1);
        expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 5);
        expect(refreshNavigator.getSessionProgress().index).toBe(1);
    });

    test('repeated observer passes never advance on their own', () => {
        nextNavigator._update();
        nextNavigator._update();

        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(refreshNavigator.getSessionProgress().index).toBe(0);
    });

    // The nav row is the game's own and may also carry another script's bar; an item
    // Toolasha put there must hold its size rather than get squeezed into wrapping.
    test('cannot shrink or wrap in the shared nav row', () => {
        expect(nextButton().style.flexShrink).toBe('0');
        expect(nextButton().style.whiteSpace).toBe('nowrap');
    });

    // On a phone-width marketplace our nowrap items overran the row and squeezed the game's own
    // buttons until their labels were cut off (measured in Firefox, Chromium and WebKit); the row
    // wraps instead. happy-dom does no layout, so this pins the declaration.
    test('lets the row wrap rather than squeeze the game buttons, and stops once the button is gone', () => {
        // happy-dom cannot parse a relative `:has(> …)`; evaluate the installed rule the way a
        // browser would: the row wraps while it has a direct child that is one of ours.
        const rowWraps = (row) =>
            Boolean(document.getElementById(NAV_ROW_WRAP_STYLE_ID)) &&
            [...row.children].some((child) => OUR_NAV_ROW_ITEMS.some((sel) => child.matches(sel)));
        const row = nextButton().parentElement;
        expect(rowWraps(row)).toBe(true);
        // Nothing written onto the game's own row, so cleanup has nothing to undo
        expect(row.style.flexWrap).toBe('');

        nextNavigator.cleanup();
        expect(rowWraps(row)).toBe(false);
        expect(row.style.flexWrap).toBe('');
    });
});

describe('on the last listing', () => {
    beforeEach(() => {
        refreshNavigator.advanceSession();
        mocks.navigate.mockClear();
        drawOrderBook('sword', 5);
        nextNavigator._update();
    });

    test('the button offers the way back instead of a next item', () => {
        expect(nextButton().textContent).toBe('Back to My Listings');
    });

    test('clicking it ends the session, restores the native button and returns to the table', () => {
        const native = nativeRefresh();
        nextButton().click();

        expect(mocks.backToListings).toHaveBeenCalledTimes(1);
        // Its double-click lands on the Refresh that takes this spot, which must not start a new round
        expect(refreshNavigator._justReturned()).toBe(true);
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(refreshNavigator.getSessionProgress()).toBeNull();
        expect(native.style.display).toBe('');
        expect(nextButton()).toBeNull();
    });
});

describe('when the page is not the session’s current listing', () => {
    test('a different item leaves the native Refresh button alone', () => {
        drawOrderBook('sword', 5); // session is still on the plank
        nextNavigator._update();

        expect(nextButton()).toBeNull();
        expect(nativeRefresh().style.display).toBe('');
    });

    test('a matching item at a different enhancement level does not count', () => {
        drawOrderBook('plank', 3);
        nextNavigator._update();

        expect(nextButton()).toBeNull();
    });

    test('with no session at all the button is removed again', () => {
        drawOrderBook('plank');
        nextNavigator._update();
        expect(nextButton()).toBeTruthy();

        refreshNavigator.endSession();
        nextNavigator._update();

        expect(nextButton()).toBeNull();
        expect(nativeRefresh().style.display).toBe('');
    });

    test('an unknown sprite is not resolved into an item', () => {
        refreshNavigator.endWait();
        drawOrderBook('not_a_real_item');
        nextNavigator._update();

        expect(nextButton()).toBeNull();
    });
});

describe('one spot while stepping through', () => {
    /** Swap the open item in place, keeping the nav row, as the game's re-render does */
    function openItem(spriteId, level = 0) {
        const badge = level ? `<div class="Item_enhancementLevel__x">+${level}</div>` : '';
        document.querySelector('.MarketplacePanel_currentItem__3ercC').innerHTML =
            `<svg><use href="/static/media/items_sprite.svg#${spriteId}"></use></svg>${badge}`;
    }

    /** Start a session over these listings with the first one's book already open */
    function session(listings, withAllLevels = false) {
        refreshNavigator.endSession();
        refreshNavigator.session = {
            items: listings.map(([itemHrid, enhancementLevel]) => ({ itemHrid, enhancementLevel, listingId: null })),
            currentIndex: 0,
        };
        drawOrderBook(listings[0][0].split('/')[2], listings[0][1]);
        const row = nativeRefresh().parentElement;
        row.insertAdjacentHTML('afterbegin', '<button id="all">All Items</button>');
        if (withAllLevels) nativeRefresh().insertAdjacentHTML('beforebegin', '<button>All Levels</button>');
        nextNavigator._update();
    }

    const THREE = [
        ['/items/plank', 0],
        ['/items/sword', 5],
        ['/items/plank', 3],
    ];

    afterEach(() => vi.useRealTimers());

    test.each([false, true])('Next is drawn first and appended last (All Levels: %s)', (withAllLevels) => {
        session(THREE, withAllLevels);

        expect(nextButton().parentElement.lastElementChild).toBe(nextButton());
        const css = document.getElementById('toolasha-listing-step-buttons').textContent;
        expect(css).toMatch(/#mwi-listing-next-btn \{[^}]*order: -1;/);
    });

    test('keeps its place, disabled, while the next listing loads, and swallows a second press', () => {
        session(THREE);
        const button = nextButton();
        button.click();

        expect(nextButton()).toBe(button);
        expect(button.disabled).toBe(true);
        expect(nativeRefresh().style.display).toBe('none');

        // Even a press that reaches the handler does nothing
        nextNavigator._handleClick();
        expect(mocks.navigate).toHaveBeenCalledTimes(1);
        expect(refreshNavigator.getSessionProgress().index).toBe(1);

        openItem('sword', 5);
        nextNavigator._update();
        expect(nextButton().disabled).toBe(false);
        expect(nextButton().textContent).toBe('Next (2/3)');
    });

    test('is there at once after Refresh, before the item is readable', () => {
        session(THREE);
        refreshNavigator.session = { items: [{ itemHrid: '/items/sword', enhancementLevel: 5 }], currentIndex: 0 };
        refreshNavigator._navigateToCurrent();
        document.querySelector('.MarketplacePanel_currentItem__3ercC').remove();
        nextNavigator._update();

        expect(nextButton().disabled).toBe(true);
    });

    test('a row the game draws again mid-load gets the waiting button back', () => {
        session(THREE);
        nextButton().click();
        document.body.innerHTML =
            '<div class="MarketplacePanel_marketNavButtonContainer__q"><button id="native-refresh">Refresh</button></div>';
        nextNavigator._update();

        expect(nextButton().disabled).toBe(true);
        expect(nativeRefresh().style.display).toBe('none');
    });

    test('Refresh on a count row that stayed mounted takes a press during a Next wait', () => {
        const refresh = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Refresh');
        refreshNavigator.endWait();
        document.body.insertAdjacentHTML(
            'beforeend',
            `<div class="MarketplacePanel_currentItem__3ercC">
                <svg><use href="/static/media/items_sprite.svg#plank"></use></svg>
            </div>
            <div class="MarketplacePanel_marketNavButtonContainer__q"><button>Refresh</button></div>`
        );
        nextNavigator._update();
        nextButton().click();
        mocks.navigate.mockClear();

        refresh.click();
        refresh.click();

        expect(mocks.navigate).toHaveBeenCalledTimes(1);
    });

    test('restores the row when the wanted item never opens', () => {
        vi.useFakeTimers();
        session(THREE);
        nextButton().click();
        vi.advanceTimersByTime(3999);
        expect(nextButton()).not.toBeNull();

        vi.advanceTimersByTime(1);
        expect(nextButton()).toBeNull();
        expect(nativeRefresh().style.display).toBe('');
    });

    test('restores the row at once when the player opens another item mid-load', () => {
        session(THREE);
        nextButton().click();
        openItem('plank', 7);
        nextNavigator._update();

        expect(nextButton()).toBeNull();
        expect(nativeRefresh().style.display).toBe('');
        expect(refreshNavigator.isWaiting()).toBe(false);
    });

    test('does not wait between a buy and a sell of the same book', () => {
        session([
            ['/items/plank', 0],
            ['/items/plank', 0],
        ]);
        nextButton().click();

        expect(refreshNavigator.isWaiting()).toBe(false);
        expect(nextButton().disabled).toBe(false);
        expect(nextButton().textContent).toBe('Back to My Listings');
    });

    test('the way back wraps in the same button, on one listing only too', () => {
        session([['/items/plank', 0]]);

        expect(nextButton().textContent).toBe('Back to My Listings');
        expect(nextButton().hasAttribute('data-mwi-two-line')).toBe(true);
        expect(nextButton().style.whiteSpace).toBe('normal');
    });

    test('cleanup mid-load leaves no button, stylesheet or timer', () => {
        vi.useFakeTimers();
        session(THREE);
        nextButton().click();
        expect(document.getElementById('toolasha-listing-step-buttons')).not.toBeNull();
        nextNavigator.cleanup();
        // The sheet is Refresh's too, so Next switching off alone leaves it
        expect(document.getElementById('toolasha-listing-step-buttons')).not.toBeNull();
        refreshNavigator.cleanup();

        expect(nextButton()).toBeNull();
        expect(nativeRefresh().style.display).toBe('');
        expect(document.getElementById('toolasha-listing-step-buttons')).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('_update() page search', () => {
    test('does not search the page for the button container while no session is active', () => {
        refreshNavigator.endSession();
        const search = vi.spyOn(document, 'querySelector');

        nextNavigator._update();

        expect(search).not.toHaveBeenCalled();
        search.mockRestore();
    });

    test('still finds the container and adds Next while a session is active', () => {
        drawOrderBook('plank');
        nextNavigator._update();

        expect(nextButton()).not.toBeNull();
    });
});

describe('a list another script hands over', () => {
    const GIVEN = {
        items: [
            { itemHrid: '/items/sword', enhancementLevel: 3 },
            { itemHrid: '/items/sword' },
            { itemHrid: '/items/plank' },
        ],
    };

    afterEach(() => vi.useRealTimers());

    test('opens one book per press, needs no redraw for a book already open, and ends with Done', () => {
        vi.useFakeTimers();
        refreshNavigator.endSession();
        // Already open, at another level than the one given: no DOM change will follow
        drawOrderBook('sword', 5);

        expect(refreshNavigator.startGiven(GIVEN)).toEqual({ started: true });
        expect(mocks.navigate.mock.calls).toEqual([['/items/sword', 3]]);
        expect(refreshNavigator.isWaiting()).toBe(false);
        expect(nextButton().textContent).toBe('Next (1/2)');

        vi.advanceTimersByTime(60_000);
        nextNavigator._update();
        expect(mocks.navigate).toHaveBeenCalledTimes(1);

        nextButton().click();
        expect(mocks.navigate.mock.calls).toEqual([
            ['/items/sword', 3],
            ['/items/plank', 0],
        ]);
        drawOrderBook('plank');
        nextNavigator._update();
        expect(nextButton().textContent).toBe('Done');
        expect(nextButton().hasAttribute('data-mwi-two-line')).toBe(false);

        const native = nativeRefresh();
        nextButton().click();
        nextNavigator._update();

        expect(mocks.navigate).toHaveBeenCalledTimes(2);
        expect(mocks.backToListings).not.toHaveBeenCalled();
        expect(refreshNavigator.givenWalk()).toBeNull();
        expect(nextButton()).toBeNull();
        expect(native.style.display).toBe('');
    });

    test('leaves a paused own session to be resumed at its place by Refresh', () => {
        const rows = document.body.innerHTML;
        // The own session is on the plank, and the player leaves it
        refreshNavigator.endWait();

        const items = [{ itemHrid: '/items/plank', enhancementLevel: 3 }];
        expect(refreshNavigator.startGiven({ items }).started).toBe(true);
        refreshNavigator.endWait();
        drawOrderBook('plank');
        nextNavigator._update();
        nextButton().click();
        // The open book is the own session's too: Done must not put its Next under the pointer
        nextNavigator._update();
        expect(nextButton()).toBeNull();

        document.body.innerHTML = rows;
        refreshNavigator._watch();
        refreshNavigator.refreshBtn.click();

        // Resumes after the plank
        expect(refreshNavigator.getSessionProgress()).toMatchObject({ index: 1, total: 2 });
        expect(mocks.navigate).toHaveBeenLastCalledWith('/items/sword', 5);
    });

    test.each([
        ['not a list', { items: 'sword' }, /No items/],
        ['an empty list', { items: [] }, /No items/],
        ['nothing at all', null, /No items/],
        ['more than 50', { items: Array(51).fill({ itemHrid: '/items/sword' }) }, /At most 50/],
        [
            'nothing valid',
            {
                items: [
                    null,
                    { itemHrid: '/items/nope' },
                    { itemHrid: '/items/badge' },
                    { itemHrid: '/items/sword', enhancementLevel: 21 },
                    { itemHrid: '/items/plank', enhancementLevel: 1.5 },
                ],
            },
            /Badge \(not tradable\), Sword \(bad enhancement level\), Plank \(bad/,
        ],
    ])('refuses %s', (_name, params, message) => {
        refreshNavigator.endSession();
        const result = refreshNavigator.startGiven(params);

        expect(result.started).toBe(false);
        expect(result.message).toMatch(message);
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(refreshNavigator.givenWalk()).toBeNull();
    });

    test('refuses while the own session is in progress, and when the first item cannot be opened', () => {
        const items = [{ itemHrid: '/items/sword' }];
        // Its first listing is still loading
        expect(refreshNavigator.startGiven({ items }).message).toMatch(/in progress/);
        // Its Next button is on screen
        drawOrderBook('plank');
        nextNavigator._update();
        expect(refreshNavigator.startGiven({ items }).message).toMatch(/in progress/);
        expect(mocks.navigate).not.toHaveBeenCalled();

        // Wandered off: allowed to try, and a failed open leaves no walk
        drawOrderBook('sword', 2);
        nextNavigator._update();
        mocks.navigate.mockReturnValueOnce(false);
        expect(refreshNavigator.startGiven({ items }).started).toBe(false);
        expect(refreshNavigator.givenWalk()).toBeNull();
        expect(refreshNavigator.getSessionProgress()).toMatchObject({ index: 0, total: 2 });

        // Switching off, or a character switch, ends a running given walk
        expect(refreshNavigator.startGiven({ items }).started).toBe(true);
        refreshNavigator.cleanup();
        expect(refreshNavigator.givenWalk()).toBeNull();
        expect(refreshNavigator.startGiven({ items }).message).toMatch(/turned off or not ready/);
    });
});

describe('a client in another language', () => {
    afterEach(() => vi.restoreAllMocks());

    /** A React tree as the game builds it: each nav button under a component holding its props */
    function mountFibers(buttons) {
        const fibers = buttons.map(([element, props]) => {
            const component = { memoizedProps: props, return: null };
            const host = { stateNode: element, memoizedProps: {}, return: component };
            component.child = host;
            return component;
        });
        fibers.forEach((fiber, i) => (fiber.sibling = fibers[i + 1] || null));
        const root = document.createElement('div');
        root.id = 'root';
        root._reactRootContainer = { current: { child: fibers[0] } };
        document.body.appendChild(root);
    }

    test('hides the Refresh button by its cooldown, and only that one', () => {
        drawOrderBook('plank');
        const refresh = nativeRefresh();
        refresh.textContent = '\u5237\u65b0';
        const viewAll = document.createElement('button');
        viewAll.textContent = '\u67e5\u770b\u5168\u90e8';
        const otherScript = document.createElement('button');
        refresh.parentElement.prepend(viewAll);
        refresh.parentElement.append(otherScript);
        mountFibers([
            [viewAll, { onClick: () => {} }],
            [refresh, { onClick: () => {}, cooldownMs: 4900 }],
        ]);

        nextNavigator._update();

        expect(refresh.style.display).toBe('none');
        expect(viewAll.style.display).toBe('');
        expect(otherScript.style.display).toBe('');
    });
});
