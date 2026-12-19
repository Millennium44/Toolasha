/** @vitest-environment happy-dom
 *
 * A pricing setting changed while enhancing figures are on screen: the order-book Profit/h column, the View All
 * Enhancement Levels lines and the buy form's pro check each redraw.
 *
 * Nothing is fired by hand. The real setter changes the setting, the real dispatch calls the listeners, and the real
 * `pricingStamp` decides whether the held routes are reused, so a listener that is missing, a setting that never
 * notifies or a stamp that misses a setting each leave the old figure on screen. Only the route search is a stand-in:
 * its cost is read from the settings.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => fallback,
        getJSON: async (key, store, fallback) => fallback,
        tryGet: async () => ({ found: false, value: undefined }),
        set: async () => true,
        setJSON: async () => true,
        setMany: async () => true,
        isRestorePending: () => false,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: () => {},
        getItemDetails: () => ({ enhancementCosts: [{ itemHrid: '/items/iron_bar', count: 1 }] }),
        getCurrentCharacterId: () => 'char-1',
        getLastOrderBooks: () => null,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../api/marketplace.js', () => ({ default: { on: () => {}, off: () => {}, priceVersion: 0 } }));
vi.mock('../../utils/enhancement-config.js', () => ({
    describeParamsSource: () => null,
    getProRatesParams: () => ({ paramsSource: 'pro', enhancingLevel: 140, teas: {} }),
    getEnhancingParams: () => ({ enhancingLevel: 100, teas: {} }),
}));
// The Tester shop setting only prices anything on the test server
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => true,
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => false }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    findQuantityInput: (modal) => modal.querySelector('div[class*="MarketplacePanel_quantityInputs"] input'),
    modalItemHrid: () => '/items/iron_sword',
    commitPriceInput: () => {},
    withPriceInput: () => {},
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ enhancementRouteCandidates: vi.fn() }));

const { default: config } = await import('../../core/config.js');
const { default: settingsStorage } = await import('../../core/settings-storage.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { enhancementRouteCandidates } = await import('../enhancement/tooltip-enhancement.js');
const { default: column, PRICING_SETTING_KEYS } = await import('./enhance-profit-column.js');
const { default: allLevels } = await import('./enhance-profit-all-levels.js');
const { default: proBidCheck } = await import('./pro-bid-check.js');

/** A value other than the default for each setting, as the settings page would store it */
const OTHER_VALUE = {
    profitCalc_pricingMode: 'optimistic',
    untradableCapeBaseValue: 'mirror',
    profitCalc_ironCowValuation: 'vendor',
};
const route = (totalCost) => ({ kind: 'protection', totalCost, totalTime: 10_800, hours: 3, attempts: 120 });

/** The setting being switched, and the value it had before */
let watched = null;
/** Switch a setting the way the settings page does: a checkbox through setSetting, a dropdown through setSettingValue */
const change = (key) => {
    if (key in OTHER_VALUE) config.setSettingValue(key, OTHER_VALUE[key]);
    else config.setSetting(key, !config.getSetting(key));
};
const current = (key) => (key in OTHER_VALUE ? config.getSettingValue(key) : config.getSetting(key));

const feed = () => {
    const orderBooks = [];
    orderBooks[5] = { asks: [{ price: 25_000_000, quantity: 1, listingId: 1 }], bids: [] };
    for (const [event, handler] of dataManager.on.mock.calls) {
        if (event === 'market_item_order_books_updated') {
            handler({ marketItemOrderBooks: { itemHrid: '/items/iron_sword', orderBooks } });
        }
    }
};
const ICON = '<svg><use href="/static/media/items_sprite.svg#iron_sword"></use></svg>';
const BADGE = '<div class="Item_enhancementLevel__y">+5</div>';

/** Each place a figure is drawn: the page it needs, and how to read it */
const VIEWS = {
    'the Profit/h column': {
        feature: column,
        draw: () => {
            document.body.innerHTML = `<div class="MarketplacePanel_currentItem__x">${ICON}${BADGE}</div>
                <div class="MarketplacePanel_orderBooksContainer__z">${'<div class="MarketplacePanel_orderBookTableContainer__q"><table><thead><tr><th>Quantity</th><th>Price</th><th></th></tr></thead><tbody><tr><td>1</td><td><span class="MarketplacePanel_price__p">25M</span></td><td><button>Buy</button></td></tr></tbody></table></div>'.repeat(2)}</div>`;
            feed();
        },
        read: () => document.querySelector('.mwi-enh-profit-cell')?.textContent,
    },
    'the View All Enhancement Levels line': {
        feature: allLevels,
        draw: () => {
            document.body.innerHTML = `<table class="MarketplacePanel_itemSummaryTable__a"><thead><tr><th>Item</th><th class="MarketplacePanel_bestAskPrice__y">Best Ask Price</th><th class="MarketplacePanel_bestBidPrice__z">Best Bid Price</th><th>View All</th></tr></thead>
                <tbody><tr><td class="MarketplacePanel_item__x"><div class="Item_itemContainer__a">${ICON}${BADGE}</div></td>
                <td class="MarketplacePanel_bestAskPrice__y"><div><div class="MarketplacePanel_price__q"><span>25M</span></div></div></td>
                <td class="MarketplacePanel_bestBidPrice__z"></td><td></td></tr></tbody></table>`;
            feed();
        },
        read: () => document.querySelector('td[class*="bestAskPrice"] .mwi-enh-all-lines > div')?.textContent,
    },
    'the buy form\u2019s pro check': {
        feature: proBidCheck,
        draw: () => {
            document.body.innerHTML = `<div class="modal"><div class="MarketplacePanel_header__x">New Buy Listing</div>
                <div><span>Enhancement Level</span><input value="5" /></div>
                <div class="MarketplacePanel_priceInputs__x"><div class="MarketplacePanel_priceDisplay__x">25,000,000</div></div>
                <div class="MarketplacePanel_quantityInputs__x"><input value="1" /></div></div>`;
            proBidCheck.handleModal(document.querySelector('.modal'));
        },
        read: () => document.querySelector('.mwi-pro-bid-check')?.textContent,
    },
};

beforeEach(() => {
    vi.useFakeTimers();
    dataManager.on.mockClear();
    // Switching the two market features on starts them, as it does from the settings page
    config.settingsMap = settingsStorage.buildDefaults();
    for (const key of ['market_enhanceProfitPerHour', 'market_enhanceProfitAllLevels', 'itemTooltip_enhancementPath']) {
        config.setSetting(key, true);
    }
    column.quoteCache.clear();
    // The route costs more on the other value of the setting under test
    enhancementRouteCandidates.mockImplementation(() => ({
        pricesPartial: false,
        candidates: [route(current(watched.key) === watched.before ? 10_000_000 : 20_000_000)],
    }));
});

afterEach(() => {
    for (const { feature } of Object.values(VIEWS)) (feature.disable ?? feature.cleanup).call(feature);
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe.each(Object.entries(VIEWS))('%s', (name, { feature, draw, read }) => {
    const open = (key) => {
        watched = { key, before: current(key) };
        // The all-levels lines read the column's own held quotes
        feature.initialize();
        draw();
        vi.advanceTimersByTime(1000);
        const before = read();
        expect(before).toMatch(/\d/);
        return before;
    };

    test.each(PRICING_SETTING_KEYS)('%s redraws it at the new cost, with no market message', (key) => {
        const before = open(key);
        change(key);
        expect(current(key)).not.toBe(watched.before);
        vi.advanceTimersByTime(1000);
        expect(read()).toMatch(/\d/);
        expect(read()).not.toBe(before);
    });

    test('an unrelated setting leaves the held route alone', () => {
        open('profitCalc_pricingMode');
        const searches = enhancementRouteCandidates.mock.calls.length;
        change('marketSort');
        vi.advanceTimersByTime(1000);
        expect(enhancementRouteCandidates.mock.calls).toHaveLength(searches);
    });

    test('once switched off it works nothing out on a change', () => {
        open('profitCalc_pricingMode');
        (feature.disable ?? feature.cleanup).call(feature);
        const searches = enhancementRouteCandidates.mock.calls.length;
        change('profitCalc_pricingMode');
        vi.advanceTimersByTime(1000);
        expect(enhancementRouteCandidates.mock.calls).toHaveLength(searches);
    });
});
