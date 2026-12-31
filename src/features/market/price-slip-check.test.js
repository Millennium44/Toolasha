/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({ usual: null, cost: null, books: null, listings: [], settings: {}, band: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_WARNING: '#fa0',
        COLOR_INFO: '#6af',
        getSetting: () => true,
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        onSettingChange: () => {},
        onSettingsLoaded: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'me',
        getMarketListings: () => game.listings,
        getLastOrderBooks: () => game.books && { marketItemOrderBooks: game.books },
        getLastOrderBooksAt: () => Date.now(),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, className, handler) => {
            game.onModal = handler;
            return () => {};
        },
    },
}));
vi.mock('../../utils/market-values.js', async (importOriginal) => ({
    ...(await importOriginal()),
    sentBandFor: () => game.band,
    usualWorth: (hrid, level) => (typeof game.usual === 'function' ? game.usual(level) : game.usual),
}));
vi.mock('../../utils/enhancement-pricing.js', () => ({
    getProductionCostDetailed: () => ({ cost: game.cost ?? 0, partial: false }),
}));

const { default: priceSlipCheck, linePlacement } = await import('./price-slip-check.js');
const { walkPostAllowed } = await import('../../utils/market-modal.js');

const rows = (prices, quantity) => prices.map((price, i) => ({ listingId: i + 1, price, quantity }));
const book = (asks, bids, level = 0, quantity = 100) => ({
    itemHrid: '/items/cheese',
    orderBooks: { [level]: { asks: rows(asks, quantity), bids: rows(bids, quantity) } },
});
const deep = [
    { listingId: 1, price: 950, quantity: 100 },
    { listingId: 2, price: 700, quantity: 1 },
];

/** The four forms as the game builds them: title, price control, quantity, and the post button in its own row */
function form({ title = 'Post Sell Listing', price = 1000, quantity = 10, level = null, range = '' }) {
    document.body.innerHTML = `
        <div class="Modal_modalContainer__x"><div class="Modal_modal__x"><div class="Modal_modalContent__x">
        <div class="MarketplacePanel_modalContent__x">
            <div>${range}</div>
            <div class="MarketplacePanel_header__x">${title}</div>
            <svg><use href="/static/media/items_sprite.svg#cheese"></use></svg>
            ${level === null ? '' : `<div>Enhancement Level <input value="${level}"></div>`}
            <div class="MarketplacePanel_priceInputs__x"><div class="MarketplacePanel_priceDisplay__x">${price}</div></div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="${quantity}"></div>
            <div class="MarketplacePanel_postButtonContainer__x"><button class="Button_success">Post</button></div>
        </div></div></div></div>`;
    const modal = document.body.firstElementChild;
    const posted = vi.fn();
    modal.querySelector('button').addEventListener('click', posted);
    return {
        modal,
        posted,
        press: () => modal.querySelector('button').click(),
        setPrice: (value) => (modal.querySelector('[class*="priceDisplay"]').textContent = String(value)),
        setQuantity: (value) => (modal.querySelector('[class*="quantityInputs"] input').value = String(value)),
        question: () => modal.querySelector('.mwi-price-slip-question')?.textContent ?? '',
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(game, { usual: 1000, cost: null, books: null, listings: [], settings: {}, band: null });
    priceSlipCheck.initialize();
});

afterEach(() => {
    priceSlipCheck.disable();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('price slip check', () => {
    it('holds a sell at a tenth of the usual price until a second press', () => {
        const sell = form({ price: 100 });
        // The listeners that record a post listen on the document: a held press must not reach them
        const recorded = vi.fn();
        document.addEventListener('click', recorded, true);

        sell.press();
        expect(sell.posted).not.toHaveBeenCalled();
        expect(recorded).not.toHaveBeenCalled();
        expect(sell.question()).toContain('90% under the usual 1,000: you get 9,000 less in all');

        // A double click lands before the question can be read
        vi.advanceTimersByTime(100);
        sell.press();
        expect(sell.posted).not.toHaveBeenCalled();

        // Each early press starts the wait again, so a run of them never posts
        for (const wait of [300, 350, 500]) {
            vi.advanceTimersByTime(wait);
            sell.press();
        }
        expect(sell.posted).not.toHaveBeenCalled();

        // A held Enter makes no click of its own once the question is up
        const repeat = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
        sell.modal.querySelector('button').dispatchEvent(repeat);
        expect(repeat.defaultPrevented).toBe(true);

        vi.advanceTimersByTime(1000);
        sell.press();
        expect(sell.posted).toHaveBeenCalledTimes(1);
        expect(recorded).toHaveBeenCalledTimes(1);
        expect(sell.question()).toBe('');
        document.removeEventListener('click', recorded, true);
    });

    it('tells a translated form by the button that opened it', () => {
        document.body.innerHTML = '<table><tr><td><button class="Button_sell">卖</button></td></tr></table>';
        document.querySelector('button').click();
        const sell = form({ title: '挂单', price: 100 });
        sell.press();
        expect(sell.posted).not.toHaveBeenCalled();
    });

    it('asks again for a changed price, a changed count, or a late second press', () => {
        const sell = form({ price: 100 });
        const pressLater = (ms = 1000) => {
            sell.press();
            vi.advanceTimersByTime(ms);
        };

        pressLater();
        sell.setPrice(110);
        pressLater();
        sell.setQuantity(20);
        pressLater(20_000);
        pressLater();
        expect(sell.posted).not.toHaveBeenCalled();
        sell.press();
        expect(sell.posted).toHaveBeenCalledTimes(1);
    });

    const enhancedUsual = (level) => (level === 5 ? 50_000 : 1000);
    it.each([
        ['19% under', { price: 810 }, {}, false],
        ['21% under', { price: 790 }, {}, true],
        ['a tenth at Sell Now', { title: 'Sell Now', price: 100 }, {}, true],
        ['nothing known', { price: 1 }, { usual: null }, false],
        ['one stray order', { price: 99 }, { books: book([100, 1000, 1005, 1010, 1020, 1030], []) }, true],
        [
            'lowball buyers',
            { title: 'Sell Now', price: 100 },
            { books: book([1000, 1001, 1002, 1003, 1004], [100, 99, 98, 97, 96]) },
            true,
        ],
        ['the market moved', { price: 599 }, { books: book([600, 605, 610, 615, 620], [550]) }, false],
        ['moved by over half', { price: 299 }, { books: book([300, 305, 310, 315, 320], []) }, true],
        ['four offers are no market yet', { price: 599 }, { books: book([600, 605, 610, 615], []) }, true],
        [
            'five single units for a large order',
            { price: 599, quantity: 500 },
            { books: book([600, 605, 610, 615, 620], [], 0, 1) },
            true,
        ],
        [
            'bids cover Sell Now near the usual price',
            { title: 'Sell Now', price: 700, quantity: 101 },
            { books: { itemHrid: '/items/cheese', orderBooks: { 0: { asks: [], bids: deep } } } },
            false,
        ],
        [
            'a listing under standing bids counts what they pay',
            { price: 100 },
            { books: book([], [900]) },
            true,
            'you get 1,000 less in all',
        ],
        [
            'the player’s own orders are no market',
            { price: 599 },
            { books: book([600, 605, 610, 615, 620], []), listings: [{ id: 1 }, { id: 2 }] },
            true,
        ],
        ['enhanced, priced as +0', { price: 1000, level: 5 }, { usual: enhancedUsual }, true],
        ['enhanced at its own price', { price: 49_000, level: 5 }, { usual: enhancedUsual }, false],
        ['buy far over', { title: 'Post Buy Listing', price: 10_000 }, {}, true],
        ['buy 19% over', { title: 'Buy Now', price: 1190 }, {}, false],
        [
            'a high limit that fills cheaply',
            { title: 'Buy Now', price: 10_000 },
            { books: book([1000, 1001], []) },
            false,
        ],
        [
            'nothing known, a tenth of the others',
            { price: 100 },
            { usual: null, books: book([1000, 1001, 1002], []) },
            true,
        ],
        ['nothing known, one stray order', { price: 99 }, { usual: null, books: book([100, 1000], []) }, true],
        ['nothing known, one order, 40% under', { price: 600 }, { usual: null, books: book([1000], []) }, false],
        ['nothing known, one order, half', { price: 500 }, { usual: null, books: book([1000], []) }, true],
        [
            'nothing known, buy at double',
            { title: 'Post Buy Listing', price: 2000 },
            { usual: null, books: book([], [1000, 990]) },
            true,
        ],
        [
            'Buy Now at the going price of a wide spread',
            { title: 'Buy Now', price: 1000 },
            { usual: 800, books: book([1000, 1000, 1001, 1001, 1002], [700, 699, 698, 697, 696]) },
            false,
        ],
        [
            'Sell Now at the going price of a wide spread',
            { title: 'Sell Now', price: 700 },
            { books: book([1000, 1001, 1002, 1003, 1004], [700, 699, 698, 697, 696]) },
            false,
        ],
        [
            'Buy Now at twice the usual price',
            { title: 'Buy Now', price: 1000 },
            { usual: 500, books: book([1000, 1000, 1001, 1001, 1002], [700, 699, 698, 697, 696]) },
            true,
        ],
        [
            'a sale under the price range',
            { price: 100 },
            { band: { min: 550, max: 700 } },
            true,
            'you get up to 9,000 less in all',
        ],
        [
            'a buy over the range the form states',
            { title: 'Post Buy Listing', price: 1500, range: 'Tradable range: 900 – 1,100' },
            {},
            true,
            'up to 5,000 more in all',
        ],
        ['buy four times over', { title: 'Post Buy Listing', price: 4000 }, {}, true, '4 times the usual 1,000:'],
        ['buy 4.5 times over', { title: 'Post Buy Listing', price: 4500 }, {}, true, '4.5 times the usual'],
        ['under cost, no other offers', { price: 900 }, { cost: 950, books: book([], []) }, true],
        ['under cost at the going price', { price: 900 }, { cost: 950, books: book([901], []) }, false],
        ['a percentage of 50', { price: 510 }, { settings: { market_priceSlipPercent: 50 } }, false],
        ['a CJK short price is not read', { price: '9万' }, {}, false],
    ])('%s', (name, shape, state, held, says = '') => {
        Object.assign(game, state);
        const order = form(shape);
        order.press();
        expect(order.posted).toHaveBeenCalledTimes(held ? 0 : 1);
        expect(order.question()).toContain(says);
    });

    it('floats the question outside the form, so the post button stays where it was', () => {
        const sell = form({ price: 100 });
        sell.press();
        const line = sell.modal.querySelector('.mwi-price-slip-question');
        expect(line.parentElement).toBe(sell.modal);
        expect(line.style.position).toBe('absolute');
    });

    it('places the line from the measured dialog, inside the area the dialog has', () => {
        const sell = form({ price: 100 });
        const stub = (element, top, height) =>
            (element.getBoundingClientRect = () => ({ top, height, bottom: top + height, left: 0, width: 400 }));
        // The dialog area starts 50 down and ends where the dialog does, so there is no room under it
        stub(sell.modal, 50, 450);
        stub(sell.modal.querySelector('[class*="Modal_modal__"]'), 200, 300);
        sell.press();
        const line = sell.modal.querySelector('.mwi-price-slip-question');
        // Above the dialog: 200 - 4, in the area's own coordinates
        expect(line.style.top).toBe('146px');
    });

    // box: the dialog; keep: the top of its price row; view: the screen
    it.each([
        ['under a centered dialog', [200, 500], 260, 800, 40, 504],
        ['above it when the screen ends under it', [200, 790], 260, 800, 40, 156],
        ['inside it, over the title rows, when the dialog fills the screen', [10, 395], 90, 400, 60, 14],
        ['a taller line on a 412 px screen', [100, 700], 180, 800, 90, 704],
        ['at the top of the view when nothing else fits', [0, 300], 20, 300, 60, 0],
    ])('places the line %s', (name, [top, bottom], keepTop, viewBottom, height, expected) => {
        const rects = { box: { top, bottom }, keep: { top: keepTop }, view: { top: 0, bottom: viewBottom } };
        expect(linePlacement({ ...rects, height })).toBe(expected);
    });

    it('says under cost at the going price in one quiet line, and takes a stale question down', () => {
        Object.assign(game, { cost: 950, books: book([901], []) });
        const sell = form({ price: 900 });
        game.onModal(sell.modal);
        vi.advanceTimersByTime(500);
        expect(sell.modal.querySelector('.mwi-price-slip-note').textContent).toBe('Under the 950 it costs to make.');

        sell.setPrice(100);
        sell.press();
        sell.setPrice(1000);
        vi.advanceTimersByTime(500);
        expect(sell.question()).toBe('');
        expect(sell.modal.querySelector('.mwi-price-slip-note')).toBeNull();

        // Back at the old price within the 15 seconds: the question was taken down, so it is asked again
        sell.setPrice(100);
        vi.advanceTimersByTime(500);
        sell.press();
        expect(sell.posted).not.toHaveBeenCalled();
        expect(sell.question()).not.toBe('');
    });

    it('holds a walk’s press only for a price the player typed', () => {
        const buy = form({ title: 'Post Buy Listing', price: 10_000 });
        const button = buy.modal.querySelector('button');
        expect(walkPostAllowed(button)).toBe(true);

        buy.modal.querySelector('[class*="priceDisplay"]').dispatchEvent(new Event('input', { bubbles: true }));
        expect(walkPostAllowed(button)).toBe(false);
        expect(buy.question()).toContain('10 times the usual 1,000');
        vi.advanceTimersByTime(1000);
        expect(walkPostAllowed(button)).toBe(true);
    });

    it('counts a press of the best price in a walk form as the player’s price', () => {
        const buy = form({ title: 'Post Buy Listing', price: 10_000 });
        buy.modal
            .querySelector('[class*="priceInputs"]')
            .insertAdjacentHTML('beforebegin', '<span class="MarketplacePanel_bestPrice__x">1</span>');
        const press = new MouseEvent('click', { bubbles: true });
        Object.defineProperty(press, 'isTrusted', { value: true });
        buy.modal.querySelector('[class*="bestPrice"]').dispatchEvent(press);
        expect(walkPostAllowed(buy.modal.querySelector('button'))).toBe(false);
    });

    it('lets the press through when the check throws, and stops when turned off', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        game.usual = () => {
            throw new Error('broken');
        };
        const broken = form({ price: 100 });
        broken.press();
        expect(broken.posted).toHaveBeenCalledTimes(1);
        error.mockRestore();

        game.usual = 1000;
        const sell = form({ price: 100 });
        sell.press();
        priceSlipCheck.disable();
        expect(sell.question()).toBe('');
        sell.press();
        expect(sell.posted).toHaveBeenCalledTimes(1);
    });
});
