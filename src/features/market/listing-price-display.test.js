/** @vitest-environment happy-dom
 *
 * The Top Order Price column preferred the last-opened order book, which excludes
 * your own orders but goes stale the moment you leave the item. A fresh snapshot
 * undercut then stayed hidden until you re-opened the item. `_getTopOrderPrice`
 * now surfaces the snapshot when it is fresher than the book AND shows a price
 * that beats you — a price better than your own is a rival's, never your own
 * order — so an undercut appears without opening the item, and never at the cost
 * of showing your own listing or downgrading a fresher book.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const { marketMock, ageMock } = vi.hoisted(() => ({
    marketMock: {
        getPrice: vi.fn(),
        getPriceTimestamp: vi.fn(),
        getPricesBatch: vi.fn(() => new Map()),
        on: vi.fn(),
        off: vi.fn(),
    },
    ageMock: {
        orderBooksCache: {},
        estimateTimestamp: vi.fn(() => 0),
        getStalenessTooltip: vi.fn(),
        getStalenessColor: vi.fn(),
    },
}));

vi.mock('../../core/data-manager.js', () => ({ default: {} }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
const settings = vi.hoisted(() => ({}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings[key] ?? false,
        getSettingValue: (key, fallback = 1) => settings[key] ?? fallback,
        COLOR_TEXT_SECONDARY: '#999',
    },
}));
const bandMax = vi.hoisted(() => ({ value: Infinity }));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    clampToBand: (price) => (typeof price === 'number' ? Math.min(price, bandMax.value) : price),
}));
vi.mock('../../api/marketplace.js', () => ({ default: marketMock }));
vi.mock('./estimated-listing-age.js', () => ({ default: ageMock }));
vi.mock('./listing-markers.js', () => ({ default: { all: () => [] }, markerStateFor: () => ({}) }));

import listingPriceDisplay, { parseQuantityCell } from './listing-price-display.js';
import dataManager from '../../core/data-manager.js';
import { buildPlacedListing, buildPartlyFilledBuy } from '../../__fixtures__/wire/market.js';
import { syncListingScroll } from './market-mobile-layout.js';
import { installRowKeys, removeRowKeys } from '../../__fixtures__/react-row-keys.js';
import { _resetGameNumberSeparators } from '../../utils/number-parser.js';

const ITEM = '/items/bag';

/** An order book whose only bid/ask is your own listing (id 1), so it has no competitor */
function bookWithOwnOnly(isSell, ownPrice, lastUpdated) {
    const side = isSell ? 'asks' : 'bids';
    return { lastUpdated, data: { orderBooks: { 0: { [side]: [{ listingId: 1, price: ownPrice }] } } } };
}

beforeEach(() => {
    ageMock.orderBooksCache = {};
    marketMock.getPrice.mockReset();
    marketMock.getPriceTimestamp.mockReset();
});

describe('_getTopOrderPrice — fresh undercut over a stale book', () => {
    test('a fresher snapshot bid above your buy is surfaced', () => {
        ageMock.orderBooksCache[ITEM] = bookWithOwnOnly(false, 16_000_000, 1000);
        marketMock.getPrice.mockReturnValue({ ask: null, bid: 17_000_000 });
        marketMock.getPriceTimestamp.mockReturnValue(2000);

        const price = listingPriceDisplay._getTopOrderPrice(ITEM, 0, false, new Map(), new Set([1]), 16_000_000);
        expect(price).toBe(17_000_000);
    });

    test('a fresher snapshot ask below your sell is surfaced', () => {
        ageMock.orderBooksCache[ITEM] = bookWithOwnOnly(true, 920_000, 1000);
        marketMock.getPrice.mockReturnValue({ ask: 900_000, bid: null });
        marketMock.getPriceTimestamp.mockReturnValue(2000);

        const price = listingPriceDisplay._getTopOrderPrice(ITEM, 0, true, new Map(), new Set([1]), 920_000);
        expect(price).toBe(900_000);
    });

    test('a snapshot that does not beat you never overrides — and never shows your own price', () => {
        // Book has a real competitor below you (15M); snapshot bid equals your own
        ageMock.orderBooksCache[ITEM] = {
            lastUpdated: 1000,
            data: {
                orderBooks: {
                    0: {
                        bids: [
                            { listingId: 1, price: 16_000_000 }, // your own
                            { listingId: 2, price: 15_000_000 }, // competitor
                        ],
                    },
                },
            },
        };
        marketMock.getPrice.mockReturnValue({ ask: null, bid: 16_000_000 }); // == your own, not a beat
        marketMock.getPriceTimestamp.mockReturnValue(2000);

        const price = listingPriceDisplay._getTopOrderPrice(ITEM, 0, false, new Map(), new Set([1]), 16_000_000);
        expect(price).toBe(15_000_000); // the book's own-excluding competitor, not your 16M
    });

    test('a book fresher than the snapshot is trusted even if the snapshot beats you', () => {
        ageMock.orderBooksCache[ITEM] = {
            lastUpdated: 3000, // fresher than the snapshot
            data: { orderBooks: { 0: { bids: [{ listingId: 2, price: 15_000_000 }] } } },
        };
        marketMock.getPrice.mockReturnValue({ ask: null, bid: 17_000_000 });
        marketMock.getPriceTimestamp.mockReturnValue(2000); // older than the book

        const price = listingPriceDisplay._getTopOrderPrice(ITEM, 0, false, new Map(), new Set([1]), 16_000_000);
        expect(price).toBe(15_000_000);
    });

    test('a book showing you alone on the side never falls back to the snapshot echoing your own price', () => {
        ageMock.orderBooksCache[ITEM] = bookWithOwnOnly(true, 920_000, 1000);
        // The snapshot's ask is your own resting order: it cannot beat you, and must not be shown as a rival
        const priceCache = new Map([[`${ITEM}:0`, { ask: 920_000, bid: null }]]);
        marketMock.getPrice.mockReturnValue({ ask: 920_000, bid: null });
        marketMock.getPriceTimestamp.mockReturnValue(2000);

        const price = listingPriceDisplay._getTopOrderPrice(ITEM, 0, true, priceCache, new Set([1]), 920_000);
        expect(price).toBeNull();
    });

    test('a snapshot price that is another of your own resting listings is not an undercut', () => {
        // Two sells of one item: 920k (listing 1) and 900k (listing 3). The snapshot's top ask is your 900k.
        listingPriceDisplay.allListings = {
            1: {
                id: 1,
                isSell: true,
                itemHrid: ITEM,
                enhancementLevel: 0,
                price: 920_000,
                orderQuantity: 5,
                filledQuantity: 0,
            },
            3: {
                id: 3,
                isSell: true,
                itemHrid: ITEM,
                enhancementLevel: 0,
                price: 900_000,
                orderQuantity: 5,
                filledQuantity: 0,
            },
        };
        try {
            ageMock.orderBooksCache[ITEM] = {
                lastUpdated: 1000,
                data: {
                    orderBooks: {
                        0: {
                            asks: [
                                { listingId: 3, price: 900_000 },
                                { listingId: 1, price: 920_000 },
                            ],
                        },
                    },
                },
            };
            marketMock.getPrice.mockReturnValue({ ask: 900_000, bid: null });
            marketMock.getPriceTimestamp.mockReturnValue(2000);
            const own = new Set([1, 3]);

            expect(listingPriceDisplay._getTopOrderPrice(ITEM, 0, true, new Map(), own, 920_000)).toBeNull();
            // The age cell agrees with the price cell: the book has no competitor, so None
            expect(listingPriceDisplay._getTopOrderAgeMs(ITEM, 0, true, own, 920_000)).toBe(-1);

            // A rival's 900k is indistinguishable once yours is at 900k too, but a rival at 890k still beats you
            marketMock.getPrice.mockReturnValue({ ask: 890_000, bid: null });
            expect(listingPriceDisplay._getTopOrderPrice(ITEM, 0, true, new Map(), own, 920_000)).toBe(890_000);
        } finally {
            listingPriceDisplay.allListings = {};
        }
    });

    test('own listings above the tradable band still match the clamped snapshot price', () => {
        const mk = (id, price) => ({
            id,
            isSell: true,
            itemHrid: ITEM,
            enhancementLevel: 0,
            price,
            orderQuantity: 5,
            filledQuantity: 0,
        });
        listingPriceDisplay.allListings = { 1: mk(1, 90), 2: mk(2, 100) };
        bandMax.value = 80;
        try {
            // The snapshot's ask is clamped to the band's top (80); both of yours are really parked there
            marketMock.getPrice.mockReturnValue({ ask: 80, bid: null });
            marketMock.getPriceTimestamp.mockReturnValue(2000);
            expect(listingPriceDisplay._getTopOrderPrice(ITEM, 0, true, new Map(), new Set([1, 2]), 100)).toBeNull();
        } finally {
            bandMax.value = Infinity;
            listingPriceDisplay.allListings = {};
        }
    });

    test('a live-server snapshot is never mistaken for one of your own test-server listings', () => {
        listingPriceDisplay.allListings = {
            1: {
                id: 1,
                isSell: true,
                itemHrid: ITEM,
                enhancementLevel: 0,
                price: 920_000,
                orderQuantity: 5,
                filledQuantity: 0,
            },
            3: {
                id: 3,
                isSell: true,
                itemHrid: ITEM,
                enhancementLevel: 0,
                price: 900_000,
                orderQuantity: 5,
                filledQuantity: 0,
            },
        };
        marketMock.liveSourced = true;
        try {
            // The live ask happens to equal your test listing's price: still a rival's quote
            marketMock.getPrice.mockReturnValue({ ask: 900_000, bid: null });
            marketMock.getPriceTimestamp.mockReturnValue(2000);
            expect(listingPriceDisplay._isOwnRestingPrice(ITEM, 0, true, 900_000)).toBe(false);
            marketMock.liveSourced = false;
            expect(listingPriceDisplay._isOwnRestingPrice(ITEM, 0, true, 900_000)).toBe(true);
        } finally {
            marketMock.liveSourced = false;
            listingPriceDisplay.allListings = {};
        }
    });

    test('with no opened book, a snapshot undercut is surfaced directly', () => {
        marketMock.getPrice.mockReturnValue({ ask: null, bid: 17_000_000 });
        marketMock.getPriceTimestamp.mockReturnValue(2000);

        const price = listingPriceDisplay._getTopOrderPrice(ITEM, 0, false, new Map(), new Set(), 16_000_000);
        expect(price).toBe(17_000_000);
    });

    test('without the listing price it cannot judge a beat, so the book is kept', () => {
        ageMock.orderBooksCache[ITEM] = {
            lastUpdated: 1000,
            data: { orderBooks: { 0: { bids: [{ listingId: 2, price: 15_000_000 }] } } },
        };
        marketMock.getPrice.mockReturnValue({ ask: null, bid: 17_000_000 });
        marketMock.getPriceTimestamp.mockReturnValue(2000);

        const price = listingPriceDisplay._getTopOrderPrice(ITEM, 0, false, new Map(), new Set([1]), null);
        expect(price).toBe(15_000_000);
    });
});

describe('a processed table is left alone on the next order-book message', () => {
    /**
     * The My Listings table, cut down to what `updateTable` reads: a header row
     * to insert columns into and one body row per listing.
     * @returns {HTMLElement} The table
     */
    const table = () => {
        const node = document.createElement('table');
        node.innerHTML =
            '<thead><tr><th>Item</th><th>Type</th><th>Price</th><th>Quantity</th><th>Cancel</th></tr></thead>' +
            '<tbody><tr data-listing-id="1"><td>a</td><td>b</td><td>c</td><td>d</td><td>e</td></tr></tbody>';
        return node;
    };

    beforeEach(() => {
        for (const key of Object.keys(settings)) delete settings[key];
        // The setting that gates the "is every book in hand?" check — the top
        // order age column rides the My Listings side of the merged age setting
        settings['market_listingAge'] = 'myListings';
        listingPriceDisplay.allListings = {
            1: { id: 1, itemHrid: ITEM, enhancementLevel: 0, price: 100, orderQuantity: 1, filledQuantity: 0 },
        };
        listingPriceDisplay.originalRowOrder = [];
        listingPriceDisplay.sortHeaders = new Map();
        ageMock.orderBooksCache = {};
        marketMock.getPrice.mockReturnValue(null);
        marketMock.getPriceTimestamp.mockReturnValue(null);
    });

    test('with the book in the cache the table is marked done and short-circuits', () => {
        // The cache entry is `{data, lastUpdated}`. Reading `.orderBooks` off the
        // entry rather than off `.data` was always undefined, so this never
        // became true — every one of the ~21 order-book messages an item open
        // produces rebuilt the whole table and discarded the chosen sort.
        ageMock.orderBooksCache[ITEM] = { lastUpdated: 1000, data: { orderBooks: { 0: { asks: [], bids: [] } } } };

        const node = table();
        listingPriceDisplay.updateTable(node);
        expect(node.classList.contains('mwi-listing-prices-set')).toBe(true);

        const headers = node.querySelectorAll('.mwi-listing-price-header').length;
        listingPriceDisplay.updateTable(node);
        expect(node.querySelectorAll('.mwi-listing-price-header')).toHaveLength(headers);
    });

    test('with no book yet it stays unmarked, so the next message can finish the job', () => {
        const node = table();
        listingPriceDisplay.updateTable(node);
        expect(node.classList.contains('mwi-listing-prices-set')).toBe(false);
    });
});

describe('the My Listings age columns', () => {
    /** @returns {HTMLElement} A My Listings table with only the game's own columns */
    const table = () => {
        const node = document.createElement('table');
        node.innerHTML =
            '<thead><tr><th>Item</th><th>Type</th><th>Price</th><th>Quantity</th><th>Cancel</th></tr></thead>' +
            '<tbody></tbody>';
        return node;
    };

    /** @param {HTMLElement} node - A table @returns {string[]} Its injected header texts */
    const headers = (node) => [...node.querySelectorAll('.mwi-listing-price-header')].map((th) => th.textContent);

    beforeEach(() => {
        for (const key of Object.keys(settings)) delete settings[key];
    });

    test('both age columns appear together on the My Listings side', () => {
        settings['market_listingAge'] = 'myListings';
        const node = table();
        listingPriceDisplay.addTableHeaders(node);
        expect(headers(node)).toEqual(['Top Order Price', 'Top Order Age', 'Total Price', 'Listed']);
    });

    test('neither appears when age is only wanted on the order book', () => {
        settings['market_listingAge'] = 'orderBook';
        const node = table();
        listingPriceDisplay.addTableHeaders(node);
        expect(headers(node)).toEqual(['Top Order Price', 'Total Price']);
    });

    test('nor when age is off entirely', () => {
        settings['market_listingAge'] = 'off';
        const node = table();
        listingPriceDisplay.addTableHeaders(node);
        expect(headers(node)).toEqual(['Top Order Price', 'Total Price']);
    });

    test('"Both" is the My Listings side too', () => {
        settings['market_listingAge'] = 'both';
        const node = table();
        listingPriceDisplay.addTableHeaders(node);
        expect(headers(node)).toContain('Top Order Age');
        expect(headers(node)).toContain('Listed');
    });

    // The Listed column used to format elapsed time whatever the format setting
    // said, so picking Date/Time did nothing here while the order book obeyed it
    test('the Listed cell honours the elapsed format', () => {
        settings['market_listingAgeFormat'] = 'elapsed';
        const cell = listingPriceDisplay.createListedAgeCell(new Date(Date.now() - 3 * 3600_000).toISOString());
        expect(cell.textContent).toMatch(/^\d+h/);
    });

    test('the Listed cell honours the date/time format', () => {
        settings['market_listingAgeFormat'] = 'datetime';
        const cell = listingPriceDisplay.createListedAgeCell(new Date(Date.now() - 3 * 3600_000).toISOString());
        expect(cell.textContent).toMatch(/^\d{2}-\d{2} /);
    });

    // The column beside it had the same bug the Listed column was fixed for: it
    // formatted elapsed time whatever the format said, so Date/Time moved two of
    // the three age displays and left this one behind
    describe('the Top Order Age cell', () => {
        /**
         * @param {number} ageMs - What the top order's estimated age comes back as
         * @returns {{cell: HTMLElement, restore: Function}} The rendered cell
         */
        function ageCell(ageMs) {
            ageMock.orderBooksCache[ITEM] = { lastUpdated: 1000, data: { orderBooks: {} } };
            const spy = vi.spyOn(listingPriceDisplay, '_getTopOrderAgeMs').mockReturnValue(ageMs);
            const cell = listingPriceDisplay.createTopOrderAgeCell(ITEM, 0, true, new Set(), null);
            return { cell, restore: () => spy.mockRestore() };
        }

        test('honours the elapsed format, tilde intact', () => {
            settings['market_listingAgeFormat'] = 'elapsed';
            const { cell, restore } = ageCell(3 * 3600_000);
            expect(cell.textContent).toMatch(/^~\d+h/);
            restore();
        });

        test('honours the date/time format, tilde intact', () => {
            settings['market_listingAgeFormat'] = 'datetime';
            const { cell, restore } = ageCell(3 * 3600_000);
            expect(cell.textContent).toMatch(/^~\d{2}-\d{2} /);
            restore();
        });
    });
});

describe('parseQuantityCell', () => {
    test('plain and abbreviated quantities', () => {
        expect(parseQuantityCell('62075 / 405K')).toEqual({
            filledQuantity: 62075,
            orderQuantity: 405000,
            filledSuffixMultiplier: 1,
            orderSuffixMultiplier: 1000,
        });
        expect(parseQuantityCell('0 / 1')).toMatchObject({ filledQuantity: 0, orderQuantity: 1 });
    });

    test('a cell not shaped like a ratio is null', () => {
        expect(parseQuantityCell('nothing here')).toBeNull();
    });

    describe('locale-grouped quantities', () => {
        const asLocale = (value) => {
            localStorage.setItem('i18nextLng', value);
            _resetGameNumberSeparators();
        };

        afterEach(() => {
            localStorage.removeItem('i18nextLng');
            _resetGameNumberSeparators();
        });

        test('en-US comma grouping', () => {
            asLocale('en-US');
            expect(parseQuantityCell('1,234 / 5,678')).toMatchObject({
                filledQuantity: 1234,
                orderQuantity: 5678,
            });
        });

        test('de-DE period grouping — the bug this replaces', () => {
            // A hardcoded `[0-9,.]+` already tolerates comma/period swapped
            // roles by coincidence (both characters are in the class either
            // way); a space-grouping locale is the case it cannot handle at
            // all — the whole cell fails to match. This pins the de-DE case too.
            asLocale('de-DE');
            expect(parseQuantityCell('1.234 / 5.678')).toMatchObject({
                filledQuantity: 1234,
                orderQuantity: 5678,
            });
        });

        test('fr-FR space grouping — the case a comma/period union cannot reach', () => {
            asLocale('fr-FR');
            expect(parseQuantityCell('1 234 / 5 678')).toMatchObject({
                filledQuantity: 1234,
                orderQuantity: 5678,
            });
        });
    });
});

describe('My Listings scrolls sideways on phones', () => {
    afterEach(() => {
        listingPriceDisplay.clearDisplays();
        document.body.innerHTML = '';
    });

    function build(cells) {
        const host = document.createElement('div');
        const table = document.createElement('table');
        table.innerHTML = `<thead><tr><th>Status</th><th>Type</th><th>Progress</th><th>Price</th><th class="mwi-listing-price-header">Top Order Price</th><th class="mwi-listing-price-header">Total Price</th><th>Cancel</th></tr></thead>
            <tbody><tr data-price="18400000" data-mwi-total-price="17664000"><td>Active</td><td>Sell</td><td>0 / 1</td><td>18.4M</td>${cells}<td><button>Cancel</button></td></tr></tbody>`;
        host.append(table);
        document.body.append(host);
        return { host, table };
    }

    test('keeps one row with every cell, the native button, and a scrolling container; disable removes it all', () => {
        const { host, table } = build(
            '<td class="mwi-listing-price-cell">N/A</td><td class="mwi-listing-price-cell">17.66M</td>'
        );
        const cancel = table.querySelector('button');
        syncListingScroll(table);
        expect(table.querySelectorAll('tbody tr')).toHaveLength(1);
        expect(table.querySelectorAll('tbody tr > td')).toHaveLength(7);
        expect(table.querySelector('button')).toBe(cancel);
        expect(host.hasAttribute('data-mwi-listing-scroll')).toBe(true);
        expect(document.getElementById('mwi-market-mobile-layout').textContent).toContain('overflow-x: auto');
        expect(document.querySelector('.mwi-market-mobile-note, .mwi-my-listings-columns-toggle')).toBeNull();
        listingPriceDisplay.clearDisplays();
        expect(host.hasAttribute('data-mwi-listing-scroll')).toBe(false);
        expect(document.getElementById('mwi-market-mobile-layout')).toBeNull();
    });

    test('adds no marker or rules when the table carries no Toolasha cell', () => {
        const { host, table } = build('<td>N/A</td><td>17.66M</td>');
        syncListingScroll(table);
        expect(host.hasAttribute('data-mwi-listing-scroll')).toBe(false);
        expect(document.getElementById('mwi-market-mobile-layout')).toBeNull();
    });
});

describe('the Top Order Price cell without an opened book', () => {
    const RED = '#FF0000';
    const GREEN = '#00FF00';
    const own = (id, price, overrides = {}) => ({
        id,
        isSell: true,
        itemHrid: ITEM,
        enhancementLevel: 3,
        price,
        orderQuantity: 5,
        filledQuantity: 2,
        ...overrides,
    });
    /**
     * Draw the cell the way addPriceDisplays does, with getPrice and the batch agreeing on one quote.
     * @param {Object} listing - The row's listing
     * @param {{ask: number|null, bid: number|null}} quote - The market's figure for the item
     * @returns {HTMLElement} The value span
     */
    const draw = (listing, quote) => {
        marketMock.getPrice.mockReturnValue(quote);
        marketMock.getPriceTimestamp.mockReturnValue(2000);
        return listingPriceDisplay
            .createTopOrderPriceCell(
                ITEM,
                3,
                listing.isSell,
                listing.price,
                new Map([[`${ITEM}:3`, quote]]),
                new Set(Object.values(listingPriceDisplay.allListings).map((l) => l.id))
            )
            .querySelector('span');
    };

    afterEach(() => {
        listingPriceDisplay.allListings = {};
        bandMax.value = Infinity;
    });

    test('your own cheaper sell is not drawn as a red undercut on your dearer one', () => {
        const listings = { 1: own(1, 900_000), 2: own(2, 920_000), 3: own(3, 940_000) };
        listingPriceDisplay.allListings = listings;
        for (const id of [2, 3]) {
            const cell = draw(listings[id], { ask: 900_000, bid: null });
            expect(cell.style.color).not.toBe(RED);
            expect(cell.textContent).not.toContain('900');
        }
        // The cheapest of them still reads the market's figure, in green
        const cheapest = draw(listings[1], { ask: 900_000, bid: null });
        expect(cheapest.style.color).toBe(GREEN);
        expect(cheapest.textContent).toContain('900');
        // and a real rival is still red on every row
        for (const id of [1, 2, 3]) expect(draw(listings[id], { ask: 890_000, bid: null }).style.color).toBe(RED);
    });

    test('nor is your own higher buy order on your lower one', () => {
        const listings = { 1: own(1, 100, { isSell: false }), 2: own(2, 90, { isSell: false }) };
        listingPriceDisplay.allListings = listings;
        expect(draw(listings[2], { ask: null, bid: 100 }).style.color).not.toBe(RED);
        expect(draw(listings[2], { ask: null, bid: 105 }).style.color).toBe(RED);
    });
});

describe('the Top Order Price cell when the tradable range has moved away from the book', () => {
    afterEach(() => {
        bandMax.value = Infinity;
    });

    test('a dearer rival is not red for being banded below your price, and a cheaper one still is', () => {
        bandMax.value = 555;
        const draw = (isSell, ownPrice, rivalPrice) => {
            const side = isSell ? 'asks' : 'bids';
            ageMock.orderBooksCache[ITEM] = {
                lastUpdated: 3000,
                data: {
                    orderBooks: {
                        0: {
                            [side]: [
                                { listingId: 1, price: ownPrice },
                                { listingId: 2, price: rivalPrice },
                            ],
                        },
                    },
                },
            };
            const cell = listingPriceDisplay.createTopOrderPriceCell(
                ITEM,
                0,
                isSell,
                ownPrice,
                new Map(),
                new Set([1])
            );
            return cell.querySelector('span');
        };
        marketMock.getPrice.mockReturnValue(null);

        expect(draw(true, 570, 580).style.color).toBe('#00FF00');
        // The figure itself stays banded
        expect(draw(true, 570, 580).textContent).toContain('555');
        expect(draw(true, 570, 560).style.color).toBe('#FF0000');
        // A buy above the range, outbid by a higher one: banded, 555 would read as behind you
        expect(draw(false, 570, 580).style.color).toBe('#FF0000');
    });
});

describe('a column sort and the table being redrawn', () => {
    /** The game's table: two sells of different items, three native cells plus the price */
    const build = () => {
        const row = (id, item, price) =>
            `<tr data-id="${id}"><td>Active</td><td>Sell</td><td><svg><use href="/s.svg#${item}"></use></svg>0 / 5</td><td>${price}</td><td></td></tr>`;
        const host = document.createElement('div');
        host.innerHTML =
            '<table class="MarketplacePanel_myListingsTable__x"><thead><tr><th>Status</th><th>Type</th><th>Progress</th><th>Price</th><th>Collect</th></tr></thead>' +
            `<tbody>${row(1, 'bag', 300)}${row(2, 'cheese', 100)}${row(3, 'wine', 200)}</tbody></table>`;
        document.body.append(host);
        return host.querySelector('table');
    };
    const header = (table, text) =>
        [...table.querySelectorAll('thead th')].find((th) => th.textContent.replace(/\s*[▲▼#]$/, '') === text);
    const order = (table) => [...table.querySelectorAll('tbody tr')].map((row) => row.dataset.id).join();

    beforeEach(() => {
        for (const key of Object.keys(settings)) delete settings[key];
        marketMock.getPrice.mockReturnValue(null);
        marketMock.getPriceTimestamp.mockReturnValue(null);
        const listing = (id, itemHrid, price) => ({
            id,
            isSell: true,
            itemHrid,
            enhancementLevel: 0,
            price,
            orderQuantity: 5,
            filledQuantity: 0,
        });
        listingPriceDisplay.allListings = {
            1: listing(1, ITEM, 300),
            2: listing(2, '/items/cheese', 100),
            3: listing(3, '/items/wine', 200),
        };
    });

    afterEach(() => {
        listingPriceDisplay.disable();
        document.body.innerHTML = '';
    });

    test('a price update keeps the arrow on a Toolasha column, and the next click carries on from it', () => {
        const table = build();
        listingPriceDisplay.updateTable(table);
        header(table, 'Total Price').click();
        expect(header(table, 'Total Price').textContent).toBe('Total Price ▲');
        expect(order(table)).toBe('2,3,1');

        // What the market price listener does
        table.classList.remove('mwi-listing-prices-set');
        listingPriceDisplay.updateTable(table);
        expect(header(table, 'Total Price').textContent).toBe('Total Price ▲');
        expect(order(table)).toBe('2,3,1');

        header(table, 'Total Price').click();
        expect(header(table, 'Total Price').textContent).toBe('Total Price ▼');
        expect(order(table)).toBe('1,3,2');
    });

    test("turning the feature off gives the game's own headers back", () => {
        const table = build();
        listingPriceDisplay.updateTable(table);
        const price = header(table, 'Price');
        expect(price.style.cursor).toBe('pointer');
        // A redraw meanwhile must not lose track of the handler
        table.classList.remove('mwi-listing-prices-set');
        listingPriceDisplay.updateTable(table);

        listingPriceDisplay.disable();
        price.click();
        expect(price.textContent).toBe('Price');
        expect(order(table)).toBe('1,2,3');
        expect(price.style.cursor).toBe('');
        expect(price.hasAttribute('title')).toBe(false);

        // Switched on again, one click is one step of the sort
        for (const [id, hrid] of [
            [1, ITEM],
            [2, '/items/cheese'],
            [3, '/items/wine'],
        ]) {
            listingPriceDisplay.allListings[id] = { id, isSell: true, itemHrid: hrid, enhancementLevel: 0 };
            Object.assign(listingPriceDisplay.allListings[id], { orderQuantity: 5, filledQuantity: 0 });
            listingPriceDisplay.allListings[id].price = { 1: 300, 2: 100, 3: 200 }[id];
        }
        listingPriceDisplay.updateTable(table);
        price.click();
        expect(price.textContent).toBe('Price ▲');
        expect(order(table)).toBe('2,3,1');
    });
});

describe('a login snapshot sent again on a reconnect', () => {
    const handlers = {};
    let current;
    const held = () => Object.values(listingPriceDisplay.allListings).map((listing) => listing.id);
    /** The login message, with the data manager holding the same list unless told otherwise */
    const login = (myMarketListings, merged = myMarketListings, id = 900001) => {
        if (merged) current = merged;
        handlers.character_initialized({ character: { id }, myMarketListings });
    };

    beforeEach(() => {
        current = [];
        dataManager.on = (event, handler) => {
            handlers[event] = handler;
        };
        dataManager.off = () => {};
        dataManager.getCurrentCharacterId = () => 900001;
        dataManager.getMarketListings = () => [...current];
        listingPriceDisplay.setupWebSocketListeners();
    });

    afterEach(() => {
        listingPriceDisplay.unregisterWebSocket?.();
        listingPriceDisplay.unregisterWebSocket = null;
        listingPriceDisplay.allListings = {};
        listingPriceDisplay.expiredListings = {};
        removeRowKeys();
        document.body.innerHTML = '';
        for (const key of ['on', 'off', 'getCurrentCharacterId', 'getMarketListings']) delete dataManager[key];
    });

    test('replaces the held listings, so one collected elsewhere does not linger', () => {
        login([buildPlacedListing({ id: 1 }), buildPlacedListing({ id: 2 }), buildPartlyFilledBuy()]);
        expect(held()).toHaveLength(3);

        // Listing 2 was collected on another device while this page was disconnected
        login([buildPlacedListing({ id: 1 }), buildPartlyFilledBuy()]);
        expect(held()).not.toContain(2);
        expect(held()).toHaveLength(2);

        // A message without the field says nothing about the listings
        login(undefined);
        expect(held()).toHaveLength(2);
        // and an empty list is a real answer
        login([]);
        expect(held()).toEqual([]);
    });

    test('ending a sort does not put back the row of a listing that left on a reconnect', () => {
        document.body.innerHTML =
            '<table class="MarketplacePanel_myListingsTable__a"><thead><tr><th>Status</th></tr></thead><tbody>' +
            '<tr id="r1"><td>Filled</td></tr><tr id="r2"><td>Active</td></tr><tr id="r3"><td>Filled</td></tr>' +
            '</tbody></table>';
        const node = document.querySelector('table');
        const rowIds = () => [...node.querySelectorAll('tbody tr')].map((tr) => tr.id);
        login([1, 2, 3].map((id) => buildPlacedListing({ id })));
        listingPriceDisplay.wireHeaderSorting(node);
        const header = node.querySelector('th');
        header.click();
        expect(rowIds()).toEqual(['r2', 'r1', 'r3']);
        header.click();

        // Listing 3 was collected on another device: the login list lacks it and the game takes its row out
        login([1, 2].map((id) => buildPlacedListing({ id })));
        document.getElementById('r3').remove();
        header.click();
        expect(rowIds()).toEqual(['r1', 'r2']);
        listingPriceDisplay.clearDisplays();
    });

    test('a listing update merged while the login was processed is not undone', () => {
        // The message as sent holds 1 and 2; before the event arrived 2 was canceled and 3 placed
        const asSent = [buildPlacedListing({ id: 1 }), buildPlacedListing({ id: 2 })];
        login(asSent, [buildPlacedListing({ id: 1 }), buildPlacedListing({ id: 3, enhancementLevel: 5 })]);
        expect(held()).toEqual([1, 3]);
    });

    test('an expired listing leaves with its update, as it leaves the data manager list', () => {
        login([buildPlacedListing({ id: 1 }), buildPlacedListing({ id: 2 })]);
        handlers.market_listings_updated({
            endMarketListings: [buildPlacedListing({ id: 2, status: '/market_listing_status/expired' })],
        });
        expect(held()).toEqual([1]);
    });

    describe('with an expired listing', () => {
        const EXPIRED = '/market_listing_status/expired';
        /** Three identical sells apart from id and collectable coins; 2, in the middle, is the expired one */
        const listing = (id, status) =>
            buildPlacedListing({ id, unclaimedCoinCount: id * 100, ...(status ? { status } : {}) });
        const expired = () => listing(2, EXPIRED);

        /** A My Listings table drawing one row per id, 2 as expired */
        const draw = (ids, keyed = true) => {
            const sample = listing(1);
            const cells = (id) =>
                `<td>${id === 2 ? 'Expired' : 'Active'}</td><td>${sample.isSell ? 'Sell' : 'Buy'}</td>` +
                `<td><svg><use href="/s.svg#${sample.itemHrid.split('/').pop()}"></use></svg>` +
                `${sample.filledQuantity} / ${sample.orderQuantity}</td><td>${sample.price}</td><td></td>`;
            document.body.innerHTML =
                '<div><table><thead><tr><th></th><th></th><th></th><th></th><th></th></tr></thead><tbody>' +
                ids.map((id) => `<tr>${cells(id)}</tr>`).join('') +
                '</tbody></table></div>';
            // happy-dom gives an SVG <use> no href.baseVal
            for (const use of document.querySelectorAll('use')) {
                Object.defineProperty(use, 'href', { value: { baseVal: use.getAttribute('href') } });
            }
            const table = document.querySelector('div');
            const tbody = table.querySelector('tbody');
            removeRowKeys();
            if (keyed) {
                installRowKeys(
                    tbody,
                    [...tbody.children].map((row, i) => [row, String(ids[i])])
                );
            }
            return table;
        };
        const shown = (table) =>
            [...table.querySelectorAll('tbody tr')].map((row) => [
                row.dataset.listingId,
                row.dataset.unclaimedCoinCount,
            ]);
        const own = (...ids) => ids.map((id) => [String(id), String(id * 100)]);

        const expire = () => handlers.market_listings_updated({ endMarketListings: [expired()] });
        const atLogin = () => login([listing(1), expired(), listing(3)]);
        const byUpdate = () => {
            login([listing(1), listing(2), listing(3)]);
            expire();
        };

        for (const keyed of [true, false]) {
            const how = keyed ? 'keyed rows' : 'rows without keys';

            test.each([
                ['held at login and drawn', atLogin, [1, 2, 3]],
                ['held at login and not drawn', atLogin, [1, 3]],
                ['expiring by update and drawn', byUpdate, [1, 2, 3]],
                ['expiring by update and removed', byUpdate, [1, 3]],
            ])(`%s: the columns show, each row its own (${how})`, (_name, arrive, ids) => {
                arrive();
                const table = draw(ids, keyed);

                listingPriceDisplay.updateTable(table);

                expect(table.querySelector('.mwi-listing-price-header')).not.toBeNull();
                expect(shown(table)).toEqual(own(...ids));
            });
        }

        test('a drawn expired row the data manager has already dropped does not hide the columns', () => {
            login([listing(1), listing(3)]);
            const table = draw([1, 2, 3], false);

            listingPriceDisplay.updateTable(table);

            expect(table.querySelector('.mwi-listing-price-header')).not.toBeNull();
            expect(shown(table)[0]).toEqual(own(1)[0]);
            expect(shown(table)[2]).toEqual(own(3)[0]);
        });

        test('a table not yet redrawn for a new listing is waited for, not taken as complete', () => {
            login([listing(1), expired()]);
            const table = draw([1, 2]);
            login([listing(1), expired(), listing(3)]);

            listingPriceDisplay.updateTable(table);
            expect(table.querySelector('.mwi-listing-price-header')).toBeNull();

            const redrawn = draw([1, 2, 3]);
            listingPriceDisplay.updateTable(redrawn);
            expect(shown(redrawn)).toEqual(own(1, 2, 3));
        });

        test('an expired listing is not counted as your resting order', () => {
            atLogin();
            expect(Object.keys(listingPriceDisplay.allListings)).toEqual(['1', '3']);
        });
    });

    test('a login of a character no longer current changes nothing', () => {
        login([buildPlacedListing({ id: 1 })]);
        login([buildPlacedListing({ id: 8 })], null, 900777);
        expect(held()).toEqual([1]);
    });
});

describe('rows matched to listings by the React row key', () => {
    const twin = (id, unclaimedCoinCount) => ({
        id,
        isSell: true,
        itemHrid: ITEM,
        enhancementLevel: 0,
        price: 300,
        orderQuantity: 5,
        filledQuantity: 0,
        createdTimestamp: '2026-12-01T00:00:00Z',
        unclaimedCoinCount,
        unclaimedItemCount: 0,
    });
    const build = () => {
        const row = `<tr><td>Active</td><td>Sell</td><td><svg><use href="/s.svg#bag"></use></svg>0 / 5</td><td>300</td><td></td></tr>`;
        document.body.innerHTML = `<table><tbody>${row}${row}</tbody></table>`;
        const tbody = document.querySelector('tbody');
        return { tbody, rows: [...tbody.querySelectorAll('tr')] };
    };

    beforeEach(() => {
        listingPriceDisplay.allListings = { 1: twin(1, 100), 2: twin(2, 200) };
    });
    afterEach(() => {
        removeRowKeys();
        document.body.innerHTML = '';
    });

    test('two identical listings each get their own collect value and id', () => {
        const { tbody, rows } = build();
        installRowKeys(tbody, [
            [rows[0], '2'],
            [rows[1], '1'],
        ]);

        listingPriceDisplay.addDataToRows(tbody);

        expect(rows.map((row) => row.dataset.listingId)).toEqual(['2', '1']);
        expect(rows.map((row) => row.dataset.unclaimedCoinCount)).toEqual(['200', '100']);
    });

    test('a row without a key falls back to the item, price and quantity match', () => {
        const { tbody, rows } = build();
        installRowKeys(tbody, [
            [rows[0], null],
            [rows[1], '1'],
        ]);

        listingPriceDisplay.addDataToRows(tbody);

        expect(rows.map((row) => row.dataset.listingId)).toEqual(['2', '1']);
    });
});

describe('Total Price of a filled buy (measured live 2026-12-14)', () => {
    // 5 bought at a 59.2M limit: 3 @ 48.4M and 2 @ 59.2M. The game took 296M and parked 32.4M on the listing.
    const total = (...args) => listingPriceDisplay._computeTotalPrice('/items/amber', false, ...args);

    test('shows what the buy cost, not what was set aside', () => {
        expect(total(59200000, 5, 5, 32400000, 5)).toBe(263600000);
    });

    test('a buy at its ask has no refund and keeps the plain figure', () => {
        expect(total(574, 4, 4, 0, 4)).toBe(2296);
    });

    test('a refund that cannot belong to the fill (as big as the whole fill, or fractional) is ignored', () => {
        expect(total(100, 2, 2, 200, 2)).toBe(200);
        expect(total(100, 2, 2, 50.5, 2)).toBe(200);
    });

    test('a filled sell is still the coins waiting, and an open buy is still the unfilled remainder', () => {
        expect(listingPriceDisplay._computeTotalPrice('/items/amber', true, 100, 5, 5, 480, 0)).toBe(480);
        expect(total(100, 5, 2, 0, 2)).toBe(300);
    });
});
