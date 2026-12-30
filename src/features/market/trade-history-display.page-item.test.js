/**
 * @vitest-environment happy-dom
 *
 * Trade History Display — the "Last: Buy … | Sell …" line is about the item the page shows, whichever order book came
 * last. Its own file: the other tests of this module have no item card on their page, which is the case where the
 * line follows the message alone.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const bus = vi.hoisted(() => ({ handlers: new Set(), watchers: {}, items: null }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (_event, handler) => bus.handlers.add(handler),
        off: (_event, handler) => bus.handlers.delete(handler),
        getLastOrderBooks: () => null,
        getInitClientData: () => bus.items && { itemDetailMap: bus.items },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: () => 'instant',
        onSettingChange: () => () => {},
        COLOR_PROFIT: 'green',
        COLOR_LOSS: 'red',
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, _classes, callback) => {
            bus.watchers[name] = callback;
            return () => delete bus.watchers[name];
        },
    },
}));

// The player's own last buy of each item and level, told apart by price
const LAST_BUY = { '/items/yogurt:0': 11, '/items/sphere:0': 22, '/items/sword:0': 33, '/items/sword:7': 44 };
vi.mock('./trade-history.js', () => ({
    default: {
        isReady: () => true,
        getHistory: (itemHrid, level) => {
            const buy = LAST_BUY[`${itemHrid}:${level}`];
            return buy ? { buy, buyAt: 0, sell: null, sellAt: null } : null;
        },
    },
}));

const tradeHistoryDisplay = (await import('./trade-history-display.js')).default;

const XLINK = 'http://www.w3.org/1999/xlink';
const cardHtml = (slug) => `
    <div class="MarketplacePanel_currentItem__x"><div class="Item_item__x">
        <svg><use href="/static/items.svg#${slug}"></use></svg>
    </div></div>`;
const levelBook = {
    asks: [{ listingId: 1, price: 50, quantity: 3 }],
    bids: [{ listingId: 2, price: 40, quantity: 3 }],
};
/** Order books come as an array by enhancement level */
const push = (slug) => {
    const books = { itemHrid: `/items/${slug}`, orderBooks: Array.from({ length: 21 }, () => levelBook) };
    for (const handler of bus.handlers) handler({ marketItemOrderBooks: books });
};
const card = () => document.querySelector('[class*="MarketplacePanel_currentItem"]');
/** The game changes the icon in the card it has */
const moveInPlace = (slug) => card().querySelector('use').setAttribute('href', `/static/items.svg#${slug}`);
/** The game puts in another card, which the shared observer hears of */
const newCard = (slug) => {
    card().outerHTML = cardHtml(slug);
    bus.watchers['trade-history-display-item']?.(card());
};
const setLevel = (text) =>
    card().firstElementChild.insertAdjacentHTML('beforeend', `<div class="Item_enhancementLevel__x">${text}</div>`);
const line = () => document.querySelector('.mwi-trade-history')?.textContent ?? null;
const later = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the line and the item on screen', () => {
    beforeEach(() => {
        bus.items = null;
        document.body.innerHTML = `<div class="MarketplacePanel_marketNavButtonContainer__d"></div>${cardHtml('yogurt')}`;
        tradeHistoryDisplay.initialize();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        tradeHistoryDisplay.disable();
        document.body.innerHTML = '';
    });

    test.each([
        [
            'a late push of the item before',
            () => {
                push('yogurt');
                moveInPlace('sphere');
                push('sphere');
                push('yogurt');
            },
            22,
        ],
        [
            'another item and no push',
            () => {
                push('yogurt');
                moveInPlace('sphere');
            },
            null,
        ],
        [
            'another card and no push',
            () => {
                push('yogurt');
                newCard('sphere');
            },
            null,
        ],
        [
            'an item seen a moment ago and no push',
            () => {
                push('sphere');
                push('yogurt');
                moveInPlace('sphere');
            },
            22,
        ],
        [
            'an item seen long ago and no push',
            () => {
                const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60 * 60_000);
                push('sphere');
                clock.mockRestore();
                push('yogurt');
                moveInPlace('sphere');
            },
            null,
        ],
        [
            'the push before the page',
            () => {
                push('yogurt');
                push('sphere');
            },
            11,
            () => moveInPlace('sphere'),
            22,
        ],
        [
            'an icon with its sprite on xlink:href alone',
            () => {
                push('yogurt');
                const use = card().querySelector('use');
                use.removeAttribute('href');
                use.setAttributeNS(XLINK, 'xlink:href', '/static/items.svg#sphere');
            },
            null,
        ],
        [
            'another level of the same item',
            () => {
                newCard('sword');
                push('sword');
            },
            33,
            () => setLevel('+7'),
            44,
        ],
        [
            'a level never traded',
            () => {
                newCard('sword');
                push('sword');
            },
            33,
            () => setLevel('+5'),
            null,
        ],
        [
            'no icon on the page',
            () => {
                card().querySelector('svg').remove();
                push('yogurt');
                push('sphere');
            },
            22,
        ],
        [
            'an icon that is no item of the game',
            () => {
                bus.items = { '/items/sphere': {} };
                push('sphere');
            },
            22,
        ],
        [
            'switched off',
            () => {
                push('yogurt');
                tradeHistoryDisplay.disable();
                moveInPlace('sphere');
                push('sphere');
            },
            null,
        ],
        [
            'a new row of buttons that comes with a new item',
            () => {
                push('yogurt');
                document.body.innerHTML = `<div class="MarketplacePanel_marketNavButtonContainer__d"></div>${cardHtml('sphere')}`;
                bus.watchers['trade-history-display']();
            },
            null,
        ],
        [
            'a new row of buttons before its item card',
            () => {
                push('yogurt');
                document.body.innerHTML = '<div class="MarketplacePanel_marketNavButtonContainer__d"></div>';
                bus.watchers['trade-history-display']();
            },
            null,
            () => {
                document.body.insertAdjacentHTML('beforeend', cardHtml('yogurt'));
                bus.watchers['trade-history-display-item'](card());
            },
            11,
        ],
    ])('%s', async (_, play, shown, thenPage = null, thenShown = null) => {
        const expectLine = (price) => expect(line()).toBe(price && `Last:Buy ${price}`);
        play();
        await later();
        expectLine(shown);
        if (!thenPage) return;
        thenPage();
        await later();
        expectLine(thenShown);
    });
});
