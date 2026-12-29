/** @vitest-environment happy-dom */

/**
 * Listing Refresh Navigator — the My Listings "Refresh" button and the cycling session it starts.
 *
 * The session is the contract listing-next-navigator.js reads, so the shape of
 * getSessionProgress() matters as much as the navigation itself. The other thing worth pinning
 * down: nothing here advances without a click.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), enabled: true, listings: [], rowIds: new Map() }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => mocks.enabled } }));
vi.mock('../../core/data-manager.js', () => ({ default: { getMarketListings: () => mocks.listings } }));
vi.mock('../../utils/listing-row-ids.js', () => ({ listingIdsByRow: () => mocks.rowIds }));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: mocks.navigate,
    navigateToMyListings: vi.fn(),
}));

const { default: refreshNavigator } = await import('./listing-refresh-navigator.js');
refreshNavigator.initialize();

/**
 * @param {Array<{hrid: string, level?: number, id?: string}>} rows - Listing rows to draw. A
 *   row with no `id` is left without a `listingId` dataset — an unmatched row, the way
 *   listing-price-display leaves one it could not stamp.
 */
function drawMyListings(rows) {
    document.body.innerHTML = `
        <div class="MarketplacePanel_listingCount__abc">
            <button>Upgrade Capacity</button>
        </div>
        <table class="MarketplacePanel_myListingsTable__xyz"><tbody></tbody></table>
    `;
    const tbody = document.querySelector('tbody');
    for (const row of rows) {
        const tr = document.createElement('tr');
        tr.dataset.itemHrid = row.hrid;
        tr.dataset.enhancementLevel = String(row.level ?? 0);
        if (row.id != null) tr.dataset.listingId = row.id;
        tbody.appendChild(tr);
    }
    // The observer that normally re-injects the button after a redraw fires asynchronously.
    refreshNavigator._watch();
}

/** @returns {HTMLButtonElement|undefined} The injected Refresh button */
function refreshButton() {
    return Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Refresh');
}

beforeEach(() => {
    mocks.navigate.mockClear();
    mocks.enabled = true;
    mocks.listings = [];
    mocks.rowIds = new Map();
    drawMyListings([
        { hrid: '/items/plank', id: 'a' },
        { hrid: '/items/sword', level: 5, id: 'b' },
    ]);
});

afterEach(() => {
    refreshNavigator.cleanup();
    document.body.innerHTML = '';
});

describe('the Refresh button', () => {
    test('is drawn first in the count row, appended so the game keeps its own children in place', () => {
        const btn = refreshButton();
        expect(btn.id).toBe('mwi-listing-refresh-btn');
        expect(btn.parentElement.lastElementChild).toBe(btn);
        // happy-dom does no layout: pin the declarations that put it first at a fixed width
        const css = document.getElementById('toolasha-listing-step-buttons').textContent;
        expect(css).toMatch(/#mwi-listing-refresh-btn, #mwi-listing-next-btn \{[^}]*order: -1;[^}]*width: 6rem;/);
    });

    test('a second press before the listing opens is ignored, not queued', () => {
        refreshButton().click();
        refreshButton().click();

        expect(mocks.navigate).toHaveBeenCalledTimes(1);
        expect(refreshNavigator.getSessionProgress().index).toBe(0);
    });

    test('a redrawn count row (back on My Listings) takes presses again at once', () => {
        refreshButton().click();
        expect(refreshNavigator.isWaiting()).toBe(true);
        drawMyListings([
            { hrid: '/items/plank', id: 'a' },
            { hrid: '/items/sword', level: 5, id: 'b' },
        ]);
        refreshButton().click();

        expect(refreshNavigator.getSessionProgress().index).toBe(1);
    });

    test('takes presses again once the wait runs out', () => {
        vi.useFakeTimers();
        refreshButton().click();
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(4000);
        refreshButton().click();

        expect(mocks.navigate).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });

    test('cleanup leaves no button, stylesheet or timer', () => {
        vi.useFakeTimers();
        refreshButton().click();
        expect(document.getElementById('toolasha-listing-step-buttons')).not.toBeNull();
        refreshNavigator.cleanup();

        expect(refreshButton()).toBeUndefined();
        expect(document.getElementById('toolasha-listing-step-buttons')).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
        refreshNavigator.initialize();
    });

    test('does nothing until clicked', () => {
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(refreshNavigator.getSessionProgress()).toBeNull();
    });

    test('opens the first listing and starts a session on click', () => {
        refreshButton().click();

        expect(mocks.navigate).toHaveBeenCalledTimes(1);
        expect(mocks.navigate).toHaveBeenCalledWith('/items/plank', 0);
        expect(refreshNavigator.getSessionProgress()).toEqual({
            current: { itemHrid: '/items/plank', enhancementLevel: 0, listingId: 'a' },
            index: 0,
            total: 2,
            isLast: false,
        });
    });

    test('rows without an item hrid are left out of the session', () => {
        drawMyListings([{ hrid: '/items/plank', id: 'a' }]);
        document.querySelector('tbody').appendChild(document.createElement('tr'));
        refreshButton().click();

        expect(refreshNavigator.getSessionProgress().total).toBe(1);
    });

    test('works with listing prices switched off, when no row is stamped', () => {
        // market_showListingPrices off: listing-price-display never runs, so the rows carry only the game's keys
        drawMyListings([]);
        const rows = [0, 1, 2].map(() => document.querySelector('tbody').appendChild(document.createElement('tr')));
        mocks.rowIds = new Map([
            [rows[0], '902'],
            [rows[1], '901'],
        ]);
        mocks.listings = [
            { id: 901, itemHrid: '/items/plank', enhancementLevel: 0, isSell: true },
            { id: 902, itemHrid: '/items/sword', enhancementLevel: 5, isSell: false },
        ];
        refreshButton().click();

        expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 5);
        expect(refreshNavigator.getSessionProgress()).toMatchObject({ total: 2, current: { listingId: '902' } });
        refreshNavigator.advanceSession();
        expect(mocks.navigate).toHaveBeenLastCalledWith('/items/plank', 0);
    });

    test('a second cycle resumes at the listing after the one it stopped on', () => {
        refreshButton().click();
        refreshNavigator.advanceSession();

        // Session left sitting on the second listing; restarting wraps back to the first.
        drawMyListings([
            { hrid: '/items/plank', id: 'a' },
            { hrid: '/items/sword', level: 5, id: 'b' },
        ]);
        refreshButton().click();
        expect(refreshNavigator.getSessionProgress().index).toBe(0);
    });

    test('resumes by item identity when the current row never got a listingId', () => {
        // listing-price-display leaves a row's dataset unstamped when it can't match the row
        // to a listing (a race on load, an ambiguous quantity). Without a listingId to resume
        // on, every restart used to fall back to index 0 and re-visit listings already done.
        drawMyListings([
            { hrid: '/items/plank', id: 'a' },
            { hrid: '/items/sword', level: 5 }, // no id — unmatched row
            { hrid: '/items/ore', id: 'c' },
        ]);

        refreshButton().click(); // stops on plank (index 0)
        refreshNavigator.advanceSession(); // stops on the unmatched sword row (index 1)

        drawMyListings([
            { hrid: '/items/plank', id: 'a' },
            { hrid: '/items/sword', level: 5 }, // still unmatched
            { hrid: '/items/ore', id: 'c' },
        ]);
        refreshButton().click();

        expect(refreshNavigator.getSessionProgress().index).toBe(2);
        expect(refreshNavigator.getSessionProgress().current.itemHrid).toBe('/items/ore');
    });
});

describe('advanceSession', () => {
    test('moves one listing per call and navigates there', () => {
        refreshButton().click();
        mocks.navigate.mockClear();

        expect(refreshNavigator.advanceSession()).toBe(true);
        expect(mocks.navigate).toHaveBeenCalledTimes(1);
        expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 5);

        const progress = refreshNavigator.getSessionProgress();
        expect(progress.index).toBe(1);
        expect(progress.isLast).toBe(true);
    });

    test('refuses to run past the last listing', () => {
        refreshButton().click();
        refreshNavigator.advanceSession();
        mocks.navigate.mockClear();

        expect(refreshNavigator.advanceSession()).toBe(false);
        expect(mocks.navigate).not.toHaveBeenCalled();
    });

    test('is a no-op with no session', () => {
        expect(refreshNavigator.advanceSession()).toBe(false);
    });
});

describe('endSession', () => {
    test('clears the progress the next navigator reads', () => {
        refreshButton().click();
        refreshNavigator.endSession();
        expect(refreshNavigator.getSessionProgress()).toBeNull();
    });
});

describe('the way back', () => {
    test('the second half of a double-click on Back to My Listings does not start a new round', () => {
        vi.useFakeTimers();
        refreshButton().click();
        refreshNavigator.returnToListings();
        refreshButton().click();
        expect(refreshNavigator.getSessionProgress()).toBeNull();
        expect(mocks.navigate).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(400);
        refreshButton().click();
        expect(refreshNavigator.getSessionProgress().index).toBe(0);
        vi.useRealTimers();
    });
});

describe('watcher filtering', () => {
    /** Let the MutationObserver deliver its batch. */
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('adds the button when the listing count area is added', async () => {
        document.body.innerHTML = '';
        await flush();
        expect(refreshButton()).toBeUndefined();

        document.body.innerHTML =
            '<div class="MarketplacePanel_listingCount__abc"><button>Upgrade Capacity</button></div>';
        await flush();

        expect(refreshButton()).toBeDefined();
    });

    test('adds the button back when only a child of the count area is re-rendered', async () => {
        refreshButton().remove();
        refreshNavigator.refreshBtn = null;
        const area = document.querySelector('[class*="MarketplacePanel_listingCount"]');

        area.appendChild(document.createElement('span'));
        await flush();

        expect(refreshButton()).toBeDefined();
    });

    test('does not search the page for unrelated mutations', async () => {
        await flush();
        const search = vi.spyOn(document, 'querySelector');

        document.body.appendChild(document.createElement('div')).innerHTML = '<span class="Item_item__a">x</span>';
        await flush();

        expect(search).not.toHaveBeenCalled();
    });
});
