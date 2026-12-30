// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    settings: { market_instantOrderGap: true },
    listeners: {},
    modalItem: '/items/x',
    lastBooks: null,
    lastBooksAt: 0,
    ironCow: false,
    priceWrites: [],
    commits: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: { COLOR_WARNING: '#ffa500', getSetting: (key) => mocks.settings[key] },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => {
            (mocks.listeners[event] ||= new Set()).add(handler);
        },
        off: (event, handler) => mocks.listeners[event]?.delete(handler),
        getLastOrderBooks: () => mocks.lastBooks,
        getLastOrderBooksAt: () => mocks.lastBooksAt,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: vi.fn(() => () => {}) } }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    findQuantityInput: (modal) => modal.querySelector('div[class*="MarketplacePanel_quantityInputs"] input'),
    modalItemHrid: () => mocks.modalItem,
    // The real helper wakes the price control; here the row's input is written straight away
    commitPriceInput: () => {
        mocks.commits += 1;
    },
    withPriceInput: (modal, apply) => apply(modal.querySelector('div[class*="MarketplacePanel_priceInputs"] input')),
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => mocks.ironCow }));
vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (input, value) => {
        input.value = value;
        mocks.priceWrites.push(String(value));
    },
}));

const { getCleanupRegistryCensus } = await import('../../utils/cleanup-registry.js');
const {
    default: instantOrderGap,
    countPriceSteps,
    measureGap,
    gapText,
    walkAsks,
    fillText,
    fillAllTarget,
} = await import('./instant-order-gap.js');

const deliver = (itemHrid, ask, bid, extra = {}) => {
    for (const handler of mocks.listeners.market_item_order_books_updated || []) {
        handler({
            marketItemOrderBooks: {
                itemHrid,
                orderBooks: { 0: { asks: [{ price: ask }], bids: [{ price: bid }] }, ...extra },
            },
        });
    }
};

const open = (title = 'Sell Now', { enhancement = null } = {}) => {
    document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">${title}</div>
        ${enhancement === null ? '' : `<div><span>Enhancement Level</span><input value="${enhancement}" /></div>`}
        <div class="MarketplacePanel_quantityInputs__x"><input value="" /></div></div>`;
    return document.querySelector('.modal');
};
const line = (modal) => modal.querySelector('.mwi-instant-order-gap');

describe('counting steps', () => {
    test('adjacent prices are one step, further apart is more, equal is none', () => {
        expect(countPriceSteps(1000, 1004)).toBe(1);
        expect(countPriceSteps(1000, 1012)).toBe(3);
        expect(countPriceSteps(1000, 1000)).toBe(0);
    });

    test('an enhanced item steps five times wider', () => {
        expect(countPriceSteps(50000, 51000, 3)).toBe(1);
        expect(countPriceSteps(50000, 51000, 0)).toBe(5);
    });

    test('a huge gap stops counting at the cap', () => {
        expect(countPriceSteps(1, 1e9)).toBe(999);
    });
});

describe('measureGap', () => {
    test('best ask against best bid, null when a side is empty or they cross', () => {
        expect(measureGap({ asks: [{ price: 1012 }], bids: [{ price: 1000 }] }, 0)).toEqual({
            ask: 1012,
            bid: 1000,
            steps: 3,
        });
        expect(measureGap({ asks: [], bids: [{ price: 1000 }] }, 0)).toBeNull();
        expect(measureGap({ asks: [{ price: 900 }], bids: [{ price: 1000 }] }, 0)).toBeNull();
        expect(measureGap(undefined, 0)).toBeNull();
    });
});

describe('gapText', () => {
    test('names the steps, the per-item cost, and the total once more than one is wanted', () => {
        expect(gapText('sell', { steps: 3, each: 12 }, 0)).toBe(
            'Sell Now pays 3 price steps below the best sell offer (12 less per item)'
        );
        expect(gapText('buy', { steps: 3, each: 12 }, 10)).toBe(
            'Buy Now costs 3 price steps above the best buy offer (12 more per item), 120 for 10'
        );
    });
});

describe('InstantOrderGap', () => {
    beforeEach(() => {
        mocks.settings.market_instantOrderGap = true;
        mocks.modalItem = '/items/x';
        mocks.listeners = {};
        instantOrderGap.initialize();
    });
    afterEach(() => {
        instantOrderGap.cleanup();
        document.body.innerHTML = '';
        vi.useRealTimers();
    });

    const show = (modal) => {
        instantOrderGap.handleModal(modal);
        instantOrderGap.refresh(modal);
    };

    test('says so when the two best offers are more than one step apart, in the right wording per side', () => {
        deliver('/items/x', 1012, 1000);
        let modal = open('Sell Now');
        show(modal);
        expect(line(modal).textContent).toContain('Sell Now pays 3 price steps');

        modal = open('Buy Now');
        show(modal);
        expect(line(modal).textContent).toContain('Buy Now costs 3 price steps');
    });

    test('the line wraps inside the dialog instead of widening it, and sits before the quantity row', () => {
        deliver('/items/x', 1012, 1000);
        const modal = open();
        show(modal);
        const { width, minWidth, whiteSpace } = line(modal).style;
        expect([width, minWidth, whiteSpace]).toEqual(['0px', '100%', 'normal']);
        expect(line(modal).nextElementSibling.className).toContain('MarketplacePanel_quantityInputs');
    });

    test('adds the total for the quantity typed, and follows it', () => {
        deliver('/items/x', 1012, 1000);
        const modal = open();
        show(modal);
        const input = modal.querySelector('[class*="quantityInputs"] input');
        input.value = '10';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(line(modal).textContent).toContain('120 for 10');
    });

    test('uses the book of the enhancement level the dialog is set to', () => {
        deliver('/items/x', 1004, 1000, { 5: { asks: [{ price: 51000 }], bids: [{ price: 50000 }] } });
        const modal = open('Sell Now', { enhancement: 0 });
        show(modal);
        expect(line(modal)).toBeNull();

        // +5: 50,000 to 51,000 is one step for an enhanced item, so still silent
        const enhanced = open('Sell Now', { enhancement: 5 });
        show(enhanced);
        expect(line(enhanced)).toBeNull();

        deliver('/items/x', 1004, 1000, { 5: { asks: [{ price: 53000 }], bids: [{ price: 50000 }] } });
        const wider = open('Sell Now', { enhancement: 5 });
        show(wider);
        expect(line(wider).textContent).toContain('3 price steps');
    });

    test('stays silent for adjacent prices, a listing dialog, another item, a missing or old book, or the setting off', () => {
        deliver('/items/x', 1004, 1000);
        let modal = open();
        show(modal);
        expect(line(modal)).toBeNull();

        deliver('/items/x', 1012, 1000);
        modal = open('Sell Listing');
        show(modal);
        expect(line(modal)).toBeNull();

        mocks.modalItem = '/items/other';
        modal = open();
        show(modal);
        expect(line(modal)).toBeNull();

        mocks.modalItem = '/items/x';
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + 10 * 60 * 1000);
        modal = open();
        show(modal);
        expect(line(modal)).toBeNull();
        vi.useRealTimers();

        instantOrderGap.cleanup();
        mocks.settings.market_instantOrderGap = false;
        instantOrderGap.initialize();
        expect(instantOrderGap.isInitialized).toBe(false);
    });

    test('a book that arrives after the dialog opens draws the line, and a tighter one removes it', () => {
        const modal = open();
        show(modal);
        expect(line(modal)).toBeNull();

        deliver('/items/x', 1012, 1000);
        expect(line(modal)).not.toBeNull();

        deliver('/items/x', 1004, 1000);
        expect(line(modal)).toBeNull();
    });

    test('a closed dialog is released when the next book or dialog arrives, and old books are dropped', () => {
        const census = () => getCleanupRegistryCensus();
        const base = census();
        deliver('/items/x', 1012, 1000);
        const first = open();
        show(first);
        const held = census();
        expect(held.listeners).toBe(base.listeners + 2);
        expect(held.timeouts).toBe(base.timeouts + 1);

        first.remove();
        deliver('/items/x', 1012, 1000);
        expect(census().listeners).toBe(base.listeners);
        expect(census().timeouts).toBe(base.timeouts);
        expect(instantOrderGap.openModals.size).toBe(0);

        vi.useFakeTimers();
        deliver('/items/old', 1012, 1000);
        vi.setSystemTime(Date.now() + 10 * 60 * 1000);
        deliver('/items/x', 1012, 1000);
        expect([...instantOrderGap.orderBooks.keys()]).toEqual(['/items/x']);
    });

    test('disable removes the line and every listener, and a re-enable starts clean', () => {
        deliver('/items/x', 1012, 1000);
        const modal = open();
        show(modal);
        expect(line(modal)).not.toBeNull();

        instantOrderGap.disable();
        expect(line(modal)).toBeNull();
        expect(mocks.listeners.market_item_order_books_updated.size).toBe(0);

        instantOrderGap.initialize();
        const fresh = open();
        show(fresh);
        // The old book was dropped with the feature; nothing is shown until a book arrives
        expect(line(fresh)).toBeNull();
    });
});

// Measured live 2026-12-14 (test server, self-trade): two sell listings 3 @ 48.4M and 3 @ 59.2M, then a buy
// listing at 59.2M for 5 filled at once: 3 @ 48.4M + 2 @ 59.2M, 296M taken, 32.4M left on the listing to Collect
const LIVE_ASKS = [
    { listingId: 1, quantity: 3, price: 48400000 },
    { listingId: 2, quantity: 3, price: 59200000 },
];

describe('walkAsks and fillText', () => {
    test('the live fill: 3 @ 48.4M, 2 @ 59.2M, real cost 263.6M, 32.4M back', () => {
        const walk = walkAsks(LIVE_ASKS, 59200000, 5);
        expect(walk).toMatchObject({ filled: 5, cost: 263600000, refund: 32400000, rest: 0 });
        expect(walk.levels).toEqual([
            { price: 48400000, quantity: 3 },
            { price: 59200000, quantity: 2 },
        ]);
        expect(fillText(walk, 59200000)).toEqual({
            text: 'You actually pay 263.6M \u00b7 avg 52.72M \u00b7 32.4M back',
            title: '3 @ 48.4M, 2 @ 59.2M; total 263.6M',
        });
    });

    test('part fill: units past the asks wait as a buy order when a dearer ask is visible', () => {
        const walk = walkAsks(LIVE_ASKS, 50000000, 5);
        expect(walk).toMatchObject({ filled: 3, cost: 145200000, refund: 4800000, rest: 2, askAbove: true });
        expect(fillText(walk, 50000000).title).toContain('; 2 more wait as a buy order at 50M');
    });

    test('every visible ask taken and units left: not claimed to rest as an order', () => {
        const walk = walkAsks(LIVE_ASKS, 60000000, 10);
        expect(walk.rest).toBe(4);
        expect(fillText(walk, 60000000).title).toContain('4 more past the visible sell offers');
    });

    test('no ask at or below the price fills nothing; unsorted, duplicate-priced and empty asks are safe', () => {
        expect(fillText(walkAsks(LIVE_ASKS, 40000000, 5), 40000000).text).toBe('None fill now');
        expect(walkAsks([], 100, 5).filled).toBe(0);
        expect(walkAsks(undefined, 100, 5).filled).toBe(0);
        const walk = walkAsks(
            [
                { price: 60, quantity: 2 },
                { price: 50, quantity: 1 },
                { price: 50, quantity: 1 },
                { price: 55, quantity: 0 },
            ],
            60,
            10
        );
        expect(walk.levels).toEqual([
            { price: 50, quantity: 2 },
            { price: 60, quantity: 2 },
        ]);
        expect(walk.cost).toBe(220);
    });

    const BOOK = [
        { price: 99, quantity: 3 },
        { price: 100, quantity: 5 },
    ];
    const DEAR = [BOOK[1]];
    const SHORT = [BOOK[0]];
    it.each([
        [
            'rest known',
            BOOK,
            'Fills 3 now for 297 (avg 99) \u00b7 2 not bought: the game cancels them',
            '3 @ 99; total 297; 2 more not bought: the game cancels them',
            'Fills 3 now for 297 (avg 99) \u00b7 2 stay as a buy order at 99 (198 held)',
            '3 @ 99; total 297; 2 more wait as a buy order at 99',
        ],
        [
            'book runs out',
            SHORT,
            'Fills 3 for 297 (avg 99) from the visible book \u00b7 2 more may fill beyond it; what does not is canceled',
            '3 @ 99; total 297; 2 more past the visible sell offers; what does not fill is canceled',
            'Fills 3 for 297 (avg 99) from the visible book \u00b7 2 more may fill beyond it or stay as a buy order',
            '3 @ 99; total 297; 2 more past the visible sell offers',
        ],
        ['nothing fills', DEAR, 'None fill now: the game cancels the order', '', 'None fill now', ''],
    ])('%s: Buy Now cancels the rest, a buy listing keeps it up', (_, asks, buy, buyTitle, listing, listingTitle) => {
        const walk = walkAsks(asks, 99, 5);
        expect(fillText(walk, 99, 'buy')).toEqual({ text: buy, title: buyTitle });
        expect(fillText(walk, 99, 'listing')).toEqual({ text: listing, title: listingTitle });
    });

    test('a buy at exactly the ask pays no refund and says nothing about one', () => {
        expect(fillText(walkAsks([{ price: 574, quantity: 4 }], 574, 4), 574).text).toBe(
            'You actually pay 2,296 \u00b7 avg 574'
        );
    });
});

describe('New Buy Listing fill line', () => {
    beforeEach(() => {
        mocks.settings.market_instantOrderGap = true;
        mocks.modalItem = '/items/x';
        mocks.listeners = {};
        instantOrderGap.initialize();
    });
    afterEach(() => {
        instantOrderGap.cleanup();
        document.body.innerHTML = '';
    });

    const openForm = ({ price = '59,200,000', quantity = '5', enhancement = null } = {}) => {
        document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">Buy Listing</div>
            ${enhancement === null ? '' : `<div><span>Enhancement Level</span><input value="${enhancement}" /></div>`}
            <div class="MarketplacePanel_priceInputs__x"><div class="MarketplacePanel_input__x"><div class="MarketplacePanel_priceDisplay__x">${price}</div></div></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="${quantity}" /></div>
            <div class="MarketplacePanel_totalPrice__x">You Pay: ${price} (less if better offers exist)</div></div>`;
        const modal = document.querySelector('.modal');
        instantOrderGap.handleModal(modal);
        instantOrderGap.refresh(modal);
        return modal;
    };
    const fill = (modal) => modal.querySelector('.mwi-buy-listing-fill');
    const type = (modal, selector, value) => {
        const input = modal.querySelector(selector);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    // The game rewrites the text of the price display; no input event fires
    const setPrice = async (modal, text) => {
        modal.querySelector('[class*="priceDisplay"]').textContent = text;
        await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const book = (extra = {}) => ({ 0: { asks: LIVE_ASKS, bids: [] }, ...extra });
    const deliverBook = (orderBooks) => {
        for (const handler of mocks.listeners.market_item_order_books_updated || []) {
            handler({ marketItemOrderBooks: { itemHrid: '/items/x', orderBooks } });
        }
    };

    test('shows the walk after You Pay and follows the price text and quantity typing', async () => {
        deliverBook(book());
        const modal = openForm();
        expect(fill(modal).previousElementSibling.textContent).toContain('You Pay');
        expect(fill(modal).textContent).toBe('You actually pay 263.6M \u00b7 avg 52.72M \u00b7 32.4M back');
        expect(fill(modal).title).toBe('3 @ 48.4M, 2 @ 59.2M; total 263.6M');
        type(modal, '[class*="quantityInputs"] input', '2');
        expect(fill(modal).textContent).toBe('You actually pay 96.8M \u00b7 avg 48.4M \u00b7 21.6M back');
        await setPrice(modal, '40,000,000');
        expect(fill(modal).textContent).toBe('None fill now');
    });

    test('no book for the item: no line, and none for an empty quantity or price', () => {
        let modal = openForm();
        expect(fill(modal)).toBeNull();
        deliverBook(book());
        expect(fill(modal)).not.toBeNull();
        type(modal, '[class*="quantityInputs"] input', '');
        expect(fill(modal)).toBeNull();
        modal = openForm({ price: '' });
        expect(fill(modal)).toBeNull();
    });

    test("a form opened after the book arrived, with the module holding no copy, reads the game's last book", () => {
        mocks.lastBooksAt = Date.now();
        mocks.lastBooks = { marketItemOrderBooks: { itemHrid: '/items/x', orderBooks: book() } };
        expect(fill(openForm()).title).toContain('3 @ 48.4M, 2 @ 59.2M');
        mocks.lastBooks = { marketItemOrderBooks: { itemHrid: '/items/other', orderBooks: book() } };
        expect(fill(openForm())).toBeNull();
        mocks.lastBooks = null;
    });

    test("the game's last book is not used once it is older than the Buy Now limit, or has no arrival time", () => {
        mocks.lastBooks = { marketItemOrderBooks: { itemHrid: '/items/x', orderBooks: book() } };
        mocks.lastBooksAt = Date.now() - 6 * 60 * 1000;
        expect(fill(openForm())).toBeNull();
        mocks.lastBooksAt = 0;
        expect(fill(openForm())).toBeNull();
        mocks.lastBooks = null;
    });

    test('no asks at all: None fill now', () => {
        deliverBook({ 0: { asks: [], bids: [] } });
        expect(fill(openForm()).textContent).toBe('None fill now');
    });

    test('an enhanced item walks the book of the form level', () => {
        deliverBook(book({ 5: { asks: [{ quantity: 1, price: 70000000 }], bids: [] } }));
        const modal = openForm({ enhancement: 5, quantity: '1', price: '70000000' });
        expect(fill(modal).textContent).toBe('You actually pay 70M \u00b7 avg 70M');
    });

    test('a Sell Listing form gets nothing, and turning the feature off removes the line', () => {
        deliverBook(book());
        document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">Sell Listing</div>
            <div class="MarketplacePanel_priceInputs__x"><input value="59200000" /></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="5" /></div></div>`;
        instantOrderGap.handleModal(document.querySelector('.modal'));
        expect(document.querySelector('.mwi-buy-listing-fill')).toBeNull();
        const modal = openForm();
        expect(fill(modal)).not.toBeNull();
        instantOrderGap.disable();
        expect(fill(modal)).toBeNull();
    });
});

describe('Buy Now fill line', () => {
    beforeEach(() => {
        mocks.settings.market_instantOrderGap = true;
        mocks.modalItem = '/items/x';
        mocks.listeners = {};
        mocks.lastBooks = null;
        mocks.lastBooksAt = 0;
        instantOrderGap.initialize();
    });
    afterEach(() => {
        instantOrderGap.cleanup();
        document.body.innerHTML = '';
    });

    // Three ask levels; best bid far enough below the best ask to draw the step line
    const ASKS = [
        { quantity: 3, price: 1000 },
        { quantity: 4, price: 1100 },
        { quantity: 5, price: 1300 },
    ];
    const deliverBook = (asks = ASKS, bids = [{ quantity: 1, price: 900 }]) => {
        for (const handler of mocks.listeners.market_item_order_books_updated || []) {
            handler({ marketItemOrderBooks: { itemHrid: '/items/x', orderBooks: { 0: { asks, bids } } } });
        }
    };
    const openBuyNow = ({ price = '1,100', quantity = '5' } = {}) => {
        document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">Buy Now</div>
            <div class="MarketplacePanel_priceInputs__x"><input value="${price}" /></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="${quantity}" /></div>
            <div class="MarketplacePanel_totalPrice__x">You Pay: 5,500 (less if better offers exist)</div></div>`;
        const modal = document.querySelector('.modal');
        instantOrderGap.handleModal(modal);
        instantOrderGap.refresh(modal);
        return modal;
    };
    const fill = (modal) => modal.querySelector('.mwi-buy-listing-fill');

    test('three ask levels, quantity crossing two: average, refund against You Pay, breakdown, under the step line', () => {
        deliverBook();
        const modal = openBuyNow();
        // 3 @ 1000 + 2 @ 1100 = 5200 for 5; price x qty = 5500
        expect(fill(modal).textContent).toBe('You actually pay 5,200 \u00b7 avg 1,040 \u00b7 300 back');
        expect(fill(modal).title).toBe('3 @ 1,000, 2 @ 1,100; total 5,200');
        expect(modal.querySelector('.mwi-instant-order-gap')).not.toBeNull();
        expect(fill(modal).previousElementSibling).toBe(modal.querySelector('.mwi-instant-order-gap'));
    });

    test('shows without the step line when the best offers are adjacent', () => {
        deliverBook(ASKS, [{ quantity: 1, price: 999 }]);
        const modal = openBuyNow();
        expect(modal.querySelector('.mwi-instant-order-gap')).toBeNull();
        expect(fill(modal).textContent).toBe('You actually pay 5,200 \u00b7 avg 1,040 \u00b7 300 back');
        expect(fill(modal).previousElementSibling.textContent).toContain('You Pay');
    });

    test('quantity beyond what is available at the price: the rest is canceled, not held', () => {
        deliverBook();
        const modal = openBuyNow({ quantity: '10' });
        // 7 fill at or below 1100: 3000 + 4400 = 7400; refund is 7 x 1100 - 7400 = 300
        expect(fill(modal).textContent).toBe(
            'Fills 7 now for 7,400 (avg 1,057.14) \u00b7 300 back \u00b7 3 not bought: the game cancels them'
        );
        expect(fill(modal).title).toContain('3 @ 1,000, 4 @ 1,100; total 7,400');
    });

    test('the price is read from the priceDisplay div inside priceInputs', () => {
        deliverBook(
            [
                { quantity: 35, price: 28 },
                { quantity: 1, price: 40 },
            ],
            []
        );
        document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">Buy Now</div>
            <div class="MarketplacePanel_priceInputs__x"><div class="MarketplacePanel_input__x"><div class="MarketplacePanel_priceDisplay__x">30</div></div></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="37" /></div></div>`;
        const modal = document.querySelector('.modal');
        instantOrderGap.handleModal(modal);
        instantOrderGap.refresh(modal);
        expect(fill(modal).textContent).toBe(
            'Fills 35 now for 980 (avg 28) \u00b7 70 back \u00b7 2 not bought: the game cancels them'
        );
    });

    test('no asks in range says none fill now', () => {
        deliverBook();
        const none = 'None fill now: the game cancels the order';
        expect(fill(openBuyNow({ price: '500' })).textContent).toBe(none);
        deliverBook([], []);
        expect(fill(openBuyNow()).textContent).toBe(none);
    });

    test("a stale book draws no fill line, cached or the game's last", () => {
        mocks.lastBooks = {
            marketItemOrderBooks: { itemHrid: '/items/x', orderBooks: { 0: { asks: ASKS, bids: [] } } },
        };
        mocks.lastBooksAt = Date.now() - 6 * 60 * 1000;
        expect(fill(openBuyNow())).toBeNull();
        vi.useFakeTimers();
        deliverBook();
        vi.advanceTimersByTime(6 * 60 * 1000);
        const modal = openBuyNow();
        expect(fill(modal)).toBeNull();
        vi.useRealTimers();
    });
});

describe('Fill all button', () => {
    beforeEach(() => {
        mocks.settings.market_instantOrderGap = true;
        mocks.modalItem = '/items/x';
        mocks.listeners = {};
        mocks.lastBooks = null;
        mocks.ironCow = false;
        mocks.priceWrites = [];
        mocks.commits = 0;
        instantOrderGap.initialize();
    });
    afterEach(() => {
        instantOrderGap.cleanup();
        document.body.innerHTML = '';
    });

    const ASKS = [
        { listingId: 1, quantity: 300, price: 100 },
        { listingId: 2, quantity: 400, price: 100 },
        { listingId: 3, quantity: 200, price: 120 },
        { listingId: 4, quantity: 500, price: 130 },
    ];
    const deliverBook = (asks = ASKS) => {
        for (const handler of mocks.listeners.market_item_order_books_updated || []) {
            handler({
                marketItemOrderBooks: {
                    itemHrid: '/items/x',
                    orderBooks: { 0: { asks, bids: [{ quantity: 1, price: 90 }] } },
                },
            });
        }
    };
    const openDialog = ({
        title = 'Buy Now',
        price = '100',
        quantity = '1,000',
        range = 'Tradable range: 50 - 125',
    } = {}) => {
        document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">${title}</div>
            <div class="MarketplacePanel_priceInputs__x"><input value="${price}" /></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="${quantity}" /></div>
            <div>${range}</div></div>`;
        const modal = document.querySelector('.modal');
        instantOrderGap.handleModal(modal);
        instantOrderGap.refresh(modal);
        return modal;
    };
    const button = (modal) => modal.querySelector('.mwi-buy-listing-fill-all');

    test('fillAllTarget: lowest level whose running total covers the quantity, duplicates merged', () => {
        expect(fillAllTarget(ASKS, 1000, 100, 200)).toEqual({ price: 130, filled: 1000, capped: false });
        expect(fillAllTarget(ASKS, 800, 100, 200)).toEqual({ price: 120, filled: 800, capped: false });
        // two asks at 100 total 700, so 700 is covered at 100 and nothing above the limit is needed
        expect(fillAllTarget(ASKS, 700, 100, 200)).toBeNull();
    });

    test('fillAllTarget: a book that cannot cover, or a cover above Max, falls back to Max', () => {
        expect(fillAllTarget(ASKS, 5000, 100, 125)).toEqual({ price: 125, filled: 900, capped: true, visible: true });
        expect(fillAllTarget(ASKS, 1000, 100, 125)).toEqual({ price: 125, filled: 900, capped: true, visible: false });
        expect(fillAllTarget(ASKS, 5000, 100, null)).toBeNull();
        expect(fillAllTarget(ASKS, 5000, 125, 125)).toBeNull();
        // Max reaches no ask the limit does not
        expect(fillAllTarget(ASKS, 5000, 100, 110)).toBeNull();
    });

    test('fillAllTarget: with no range named, no further than 1.8x of the lowest ask', () => {
        const book = (high) => [
            { price: 100, quantity: 10 },
            { price: high, quantity: 1000 },
        ];
        expect(fillAllTarget(book(1_000_000), 50, 100, null)).toBeNull();
        expect(fillAllTarget(book(181), 50, 100, null)).toBeNull();
        expect(fillAllTarget(book(180), 50, 100, null)).toEqual({ price: 180, filled: 50, capped: false });
        // A dialog that names a range is bound by that alone
        expect(fillAllTarget(book(300), 50, 100, 400)).toEqual({ price: 300, filled: 50, capped: false });
    });

    test('own asks count: the game fills a buy order against them', () => {
        deliverBook(ASKS.map((ask) => ({ ...ask, own: ask.listingId === 3 })));
        const modal = openDialog({ range: 'Tradable range: 50 - 200' });
        // 700 at 100 + 200 at 120 + 100 of the 500 at 130: all 1,000 fill at 130 with the own ask at 120 counted
        expect(button(modal).textContent).toBe('Fill all 1,000 at 130');
        expect(fillAllTarget(ASKS, 900, 100, 200)).toEqual({ price: 120, filled: 900, capped: false });
    });

    test('shows under the Avg line in Buy Now and New Buy Listing, then pressing sets the price and the Avg recomputes', () => {
        deliverBook();
        const modal = openDialog({ range: 'Tradable range: 50 - 200' });
        expect(button(modal).previousElementSibling).toBe(modal.querySelector('.mwi-buy-listing-fill'));
        expect(button(modal).textContent).toBe('Fill all 1,000 at 130');
        button(modal).click();
        expect(mocks.priceWrites).toEqual(['130']);
        // Committed like Enter/blur, so the game's own You Pay follows the price
        expect(mocks.commits).toBe(1);
        expect(modal.querySelector('.mwi-buy-listing-fill').textContent).not.toContain('not bought');
        // Everything fills now: the button goes away
        expect(button(modal)).toBeNull();

        const listing = openDialog({ title: 'Buy Listing', range: 'Tradable range: 50 - 200' });
        expect(button(listing).textContent).toBe('Fill all 1,000 at 130');
    });

    test('a book that cannot cover offers Max with what fills there, and keeps the canceled-rest text', () => {
        deliverBook();
        const modal = openDialog({ quantity: '5,000', range: 'Tradable range: 50 - 125' });
        expect(button(modal).textContent).toBe('Fill 900 visible at 125 (max)');
        button(modal).click();
        expect(mocks.priceWrites).toEqual(['125']);
        expect(modal.querySelector('.mwi-buy-listing-fill').textContent).toContain('4,100 not bought');
    });

    test('no button when everything already fills, with no book, or for Iron Cow', () => {
        deliverBook();
        expect(button(openDialog({ quantity: '600' }))).toBeNull();
        instantOrderGap.orderBooks = new Map();
        expect(button(openDialog())).toBeNull();
        deliverBook();
        mocks.ironCow = true;
        expect(button(openDialog({ range: 'Tradable range: 50 - 200' }))).toBeNull();
    });

    test('an abbreviated price display is an unknown price: no fill line and no button', () => {
        deliverBook();
        document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">Buy Now</div>
            <div class="MarketplacePanel_priceInputs__x"><div class="MarketplacePanel_priceDisplay__x">100K</div></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="1,000" /></div>
            <div>Tradable range: 50 - 200</div></div>`;
        const modal = document.querySelector('.modal');
        instantOrderGap.handleModal(modal);
        instantOrderGap.refresh(modal);
        expect(modal.querySelector('.mwi-buy-listing-fill')).toBeNull();
        expect(button(modal)).toBeNull();
    });

    test('a price display abbreviated with a non-Latin unit is an unknown price too', () => {
        deliverBook();
        document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">Buy Now</div>
            <div class="MarketplacePanel_priceInputs__x"><div class="MarketplacePanel_priceDisplay__x">10\u4e07</div></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="1,000" /></div>
            <div>Tradable range: 50 - 200</div></div>`;
        const modal = document.querySelector('.modal');
        instantOrderGap.handleModal(modal);
        instantOrderGap.refresh(modal);
        expect(modal.querySelector('.mwi-buy-listing-fill')).toBeNull();
        expect(button(modal)).toBeNull();
    });

    test('pressing never writes a price at or below the exact live price', () => {
        deliverBook();
        const modal = openDialog({ range: 'Tradable range: 50 - 200' });
        expect(button(modal).textContent).toBe('Fill all 1,000 at 130');
        // The price moved up since the button was drawn
        modal.querySelector('[class*="priceInputs"] input').value = '140';
        button(modal).click();
        expect(mocks.priceWrites).toEqual([]);
        expect(mocks.commits).toBe(0);
    });

    test('a book window that runs out is not stated as fact: no held figure, and Max is labeled visible', () => {
        // Every visible ask is used and none sits above the limit: the book may continue past its top rows
        const walk = walkAsks([{ price: 100, quantity: 20 }], 100, 25);
        expect(fillText(walk, 100).text).toBe(
            'Fills 20 for 2,000 (avg 100) from the visible book \u00b7 5 more may fill beyond it or stay as a buy order'
        );
        expect(fillText(walk, 100).text).not.toContain('held');
        expect(
            fillAllTarget(
                [
                    { price: 100, quantity: 20 },
                    { price: 110, quantity: 3 },
                ],
                50,
                100,
                120
            )
        ).toEqual({
            price: 120,
            filled: 23,
            capped: true,
            visible: true,
        });
        deliverBook([
            { listingId: 1, quantity: 20, price: 100 },
            { listingId: 2, quantity: 3, price: 110 },
        ]);
        const modal = openDialog({ quantity: '50', range: 'Tradable range: 50 - 120' });
        expect(button(modal).textContent).toBe('Fill 23 visible at 120 (max)');
    });
});
