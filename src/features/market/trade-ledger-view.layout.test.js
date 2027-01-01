/**
 * @vitest-environment happy-dom
 *
 * Trade Ledger View — the dialog fits a phone-width screen.
 *
 * It was `min-width: 640px` under `max-width: 95%`; a min-width beats a
 * max-width, so on a ~390px phone the dialog was 682px wide and the overlay's
 * `align-items: center` hung it off both edges: the title clipped at the left,
 * where nothing can scroll to it, and the close button off-screen right.
 * happy-dom does no layout, so these pin the declarations; the fit was measured
 * in Firefox, Chromium and WebKit at 360 and 390px wide, and 1280px unchanged.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetSpriteSheetCache } from '../../utils/overlay-format.js';

const artwork = vi.hoisted(() => ({ navigate: vi.fn(), csv: vi.fn() }));
const world = vi.hoisted(() => ({ weeks: [], pulled: new Set() }));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    visibleTabsContainer: () => null,
    insertTabInOrder: () => {},
    navigateToMarketplace: artwork.navigate,
}));
vi.mock('../../utils/csv-export.js', async () => ({
    ...(await vi.importActual('../../utils/csv-export.js')),
    downloadCsv: artwork.csv,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        Z_MODAL: 10000,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getItemDetails: () => ({ name: 'Holy Cheese' }) },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    clampPanelToViewport: () => null,
    saveCollapsed: () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));
vi.mock('./trade-ledger-store.js', () => ({
    default: {
        getRecords: () => [],
        isReady: () => true,
        unreadText: () => null,
        onceLoaded: () => () => {},
        onPulled: (callback) => {
            world.pulled.add(callback);
            return () => world.pulled.delete(callback);
        },
    },
}));
vi.mock('./estimated-listing-age.js', () => ({
    default: { personalListings: async () => [], cachedTopOfBook: () => null },
}));
vi.mock('./mooket/market-price-store.js', () => ({ default: { get: () => null } }));
vi.mock('../../utils/trade-ledger.js', () => ({
    aggregateLedger: () => ({
        weeks: world.weeks,
        items: [
            {
                itemHrid: '/items/holy_cheese',
                enhancementLevel: 0,
                boughtQty: 10,
                boughtCoins: 1000,
                avgBuyPrice: 100,
                soldQty: 5,
                soldCoinsNet: 600,
                avgSellNet: 120,
                realizedProfit: 100,
                unmatchedRevenue: 0,
                lastActivity: Date.UTC(2026, 8, 26),
            },
        ],
    }),
}));

const { default: tradeLedgerView } = await import('./trade-ledger-view.js');

function open() {
    tradeLedgerView.openModal();
    return tradeLedgerView.modal.querySelector('.mwi-trade-ledger-content');
}

describe('the ledger dialog fits a phone-width screen', () => {
    beforeEach(() => {
        resetSpriteSheetCache();
        tradeLedgerView.filterText = '';
        artwork.navigate.mockClear();
        artwork.csv.mockClear();
    });
    afterEach(() => {
        tradeLedgerView.disable();
        document.body.innerHTML = '';
        resetSpriteSheetCache();
    });

    test('no fixed min-width wider than a phone; both bounds leave room for padding', () => {
        const content = open();
        // 640px stays the floor on a desktop, but only while the screen has room for it.
        expect(content.style.minWidth).toBe('min(640px, calc(100% - 58px))');
        expect(content.style.maxWidth).toBe('min(95%, calc(100% - 58px))');
    });

    test('the header wraps its buttons under the title rather than past the right edge', () => {
        const content = open();
        const header = content.firstElementChild;
        expect(header.querySelector('h2').textContent).toBe('Trade Ledger');
        expect(header.style.flexWrap).toBe('wrap');
    });

    test('a pull redraws the open dialog once, keeps the filter and scroll, and closing stops listening', () => {
        const content = open();
        open();
        tradeLedgerView.filterText = 'holy';
        content.scrollTop = 40;
        world.weeks = [{ weekStart: Date.UTC(2026, 8, 21), soldCoinsNet: 7, boughtCoins: 0, realizedProfit: null }];
        const draws = vi.spyOn(tradeLedgerView, 'renderContent');

        for (const callback of world.pulled) callback();

        expect(draws).toHaveBeenCalledTimes(1);
        expect(content.querySelector('.mwi-trade-ledger-weeks').textContent).toContain('7');
        expect(tradeLedgerView.filterText).toBe('holy');
        expect(content.scrollTop).toBe(40);
        tradeLedgerView.closeModal();
        expect(world.pulled.size).toBe(0);
        draws.mockRestore();
        world.weeks = [];
    });

    test('the item table scrolls sideways inside its own box', () => {
        const content = open();
        const tableContainer = content.querySelector('.mwi-trade-ledger-table-container');
        expect(tableContainer.querySelector('table')).not.toBeNull();
        expect(tableContainer.style.overflowX).toBe('auto');
    });

    test('item artwork uses identities, retains enhancement navigation and leaves CSV names plain', () => {
        document.body.innerHTML = '<svg><use xlink:href="/static/media/items_sprite.current.svg#coin"></use></svg>';
        const content = open();
        const original = tradeLedgerView.aggregates.items[0];
        tradeLedgerView.aggregates.items = [original, { ...original, itemHrid: '/items/milk', enhancementLevel: 7 }];
        tradeLedgerView.renderItemTable();
        const rows = [...content.querySelectorAll('.mwi-trade-ledger-table-container tbody tr')];
        expect(rows.map((tr) => tr.cells[0].textContent)).toEqual(['Holy Cheese', 'Holy Cheese']);
        expect(rows.map((tr) => tr.querySelector('use').getAttribute('href'))).toEqual([
            '/static/media/items_sprite.current.svg#holy_cheese',
            '/static/media/items_sprite.current.svg#milk',
        ]);
        expect(rows[1].cells[1].textContent).toBe('+7');
        rows[1].querySelector('use').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(artwork.navigate).toHaveBeenCalledExactlyOnceWith('/items/milk', 7);
        tradeLedgerView.exportCSV();
        expect(artwork.csv).toHaveBeenCalledTimes(1);
        const csv = artwork.csv.mock.calls[0][1];
        expect(csv).toContain('Holy Cheese');
        expect(csv).not.toMatch(/<svg|toolasha-item-label|items_sprite/);
    });

    test('redraw picks up a late sprite without duplicates, and an empty filter draws no icons', () => {
        const content = open();
        expect(content.querySelector('.toolasha-item-label svg')).toBeNull();
        document.body.insertAdjacentHTML(
            'afterbegin',
            '<svg><use href="/static/media/items_sprite.current.svg#coin"></use></svg>'
        );
        tradeLedgerView.renderItemTable();
        tradeLedgerView.renderItemTable();
        expect(content.querySelectorAll('.toolasha-item-label svg')).toHaveLength(1);
        tradeLedgerView.filterText = 'no matching item';
        tradeLedgerView.renderItemTable();
        expect(content.querySelectorAll('.toolasha-item-label')).toHaveLength(0);
        expect(content.textContent).toContain('No item names match');
    });
});

describe('the filtered summary line', () => {
    afterEach(() => {
        tradeLedgerView.filterText = '';
        tradeLedgerView.disable();
        document.body.innerHTML = '';
    });

    test('names revenue with an unknown cost, and says nothing when there is none', () => {
        const content = open();
        const [item] = tradeLedgerView.aggregates.items;
        const summary = () =>
            [...content.querySelectorAll('.mwi-trade-ledger-table-container div')].find((el) =>
                el.textContent.includes('matched:')
            )?.textContent;
        tradeLedgerView.filterText = 'holy';
        tradeLedgerView.aggregates.items = [item, { ...item, enhancementLevel: 3, unmatchedRevenue: 250_000 }];
        tradeLedgerView.renderItemTable();
        expect(summary()).toMatch(/realized \+200 \(\+ 250\.0K revenue with unknown cost\)$/);

        tradeLedgerView.aggregates.items = [item];
        tradeLedgerView.renderItemTable();
        expect(summary()).toMatch(/realized \+100$/);
    });
});

describe('the time-to-fill table', () => {
    afterEach(() => {
        tradeLedgerView.disable();
        document.body.innerHTML = '';
    });

    test('a median under a minute reads as a length of time, not "Just now"', () => {
        const content = open();
        const side = (medianMs) => ({
            rows: [{ id: 'atOrAbove', label: 'At/above ask', count: 3, medianMs, thin: false }],
            censored: 0,
            unpriced: 0,
            filled: 3,
            sources: { book: 3, sample: 0 },
        });
        tradeLedgerView.fillTimes = { sell: side(20_000), buy: side(5 * 60_000) };
        tradeLedgerView.renderFillTimes();

        const cells = [...content.querySelectorAll('.mwi-trade-ledger-fill-times tbody tr')].map(
            (tr) => tr.cells[1].textContent
        );
        expect(cells).toEqual(['< 1m', '5m']);
    });
});

describe('the folded ledger dialog', () => {
    afterEach(() => {
        tradeLedgerView.disable();
        document.body.innerHTML = '';
    });

    test('a folded card gives the game back its screen and clicks, and unfolding restores the backdrop', () => {
        const content = open();
        const modal = tradeLedgerView.modal;
        const before = modal.style.background;
        tradeLedgerView.minimizeCtl.setCollapsed(true);
        expect(modal.style.background).toBe('transparent');
        expect(modal.style.pointerEvents).toBe('none');
        expect(content.style.pointerEvents).toBe('auto');
        tradeLedgerView.minimizeCtl.setCollapsed(false);
        expect(modal.style.background).toBe(before);
        expect(modal.style.pointerEvents).toBe('');
    });

    test('the status line reads the newest week, or says there are no trades', () => {
        const content = open();
        const line = content.querySelector('.toolasha-minimize-summary');
        tradeLedgerView.minimizeCtl.setCollapsed(true);
        expect(line.textContent).toBe('No trades yet');
        tradeLedgerView.aggregates = { weeks: [{ soldCoinsNet: 2_500_000, realizedProfit: 120_000 }], items: [] };
        tradeLedgerView.minimizeCtl.refreshSummary();
        expect(line.textContent).toBe('Latest week: sold 2.5M net \u00b7 realized +120.0K');
        expect(content.textContent).not.toContain('could not be drawn');
    });

    test("a dialog reopened while folded shows this open's week at once, not the last open's", () => {
        const content = open();
        const line = content.querySelector('.toolasha-minimize-summary');
        tradeLedgerView.minimizeCtl.setCollapsed(true);
        expect(line.textContent).toBe('No trades yet');
        tradeLedgerView.closeModal();
        world.weeks = [{ soldCoinsNet: 2_500_000, realizedProfit: 120_000 }];
        try {
            tradeLedgerView.openModal();
            expect(line.textContent).toBe('Latest week: sold 2.5M net \u00b7 realized +120.0K');
        } finally {
            world.weeks = [];
        }
    });

    test('revenue with an unknown cost is named, and a week with no known cost says so', () => {
        const content = open();
        const line = content.querySelector('.toolasha-minimize-summary');
        tradeLedgerView.minimizeCtl.setCollapsed(true);
        tradeLedgerView.aggregates = {
            weeks: [{ soldCoinsNet: 2_500_000, realizedProfit: 120_000, unmatchedRevenue: 300_000 }],
            items: [],
        };
        tradeLedgerView.minimizeCtl.refreshSummary();
        expect(line.textContent).toBe(
            'Latest week: sold 2.5M net \u00b7 realized +120.0K on matched sales (300.0K with unknown cost)'
        );
        tradeLedgerView.aggregates = { weeks: [{ soldCoinsNet: 500_000, realizedProfit: null }], items: [] };
        tradeLedgerView.minimizeCtl.refreshSummary();
        expect(line.textContent).toBe('Latest week: sold 500.0K net \u00b7 realized \u2014 (no ledger-known cost)');
    });
});

describe('time-to-fill reads the book without the listing being measured', () => {
    test('the listing’s id reaches the cached book', async () => {
        const { default: listingAge } = await import('./estimated-listing-age.js');
        const { default: ledgerStore } = await import('./trade-ledger-store.js');
        const listing = {
            id: 7,
            itemHrid: '/items/holy_cheese',
            enhancementLevel: 0,
            isSell: true,
            price: 90,
            orderQuantity: 1,
            status: 'filled',
            timestamp: 1000,
        };
        const listings = vi.spyOn(listingAge, 'personalListings').mockResolvedValue([listing]);
        const book = vi.spyOn(listingAge, 'cachedTopOfBook').mockReturnValue(100);
        const fills = vi.spyOn(ledgerStore, 'getRecords').mockReturnValue([{ t: 2000, listingId: 7, quantity: 1 }]);
        try {
            await tradeLedgerView.loadFillTimes();
            expect(book).toHaveBeenCalledWith('/items/holy_cheese', 0, true, 7);
        } finally {
            listings.mockRestore();
            book.mockRestore();
            fills.mockRestore();
        }
    });
});
