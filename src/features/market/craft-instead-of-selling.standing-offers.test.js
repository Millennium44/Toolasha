/**
 * The real-buyers test reads the orders as they stand, through the real market API: a stale buy offer outside the
 * tradable range must not be lifted to the range's edge and read as a buyer.
 */
import { describe, test, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (key, fallback) => (key === 'profitCalc_pricingMode' ? 'hybrid' : fallback),
        onSettingChange: () => () => {},
    },
}));
/** A charm that transmutes into the orb every time */
const items = vi.hoisted(() => ({
    '/items/orb': { sellPrice: 1 },
    '/items/charm': {
        sellPrice: 1,
        alchemyDetail: {
            transmuteSuccessRate: 1,
            transmuteDropTable: [{ itemHrid: '/items/orb', dropRate: 1, minCount: 1, maxCount: 1 }],
        },
    },
}));
const handlers = vi.hoisted(() => new Map());
vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        calculateCandidateResults: (type, itemHrid) =>
            type === 'transmute'
                ? [
                      {
                          itemHrid,
                          actionsPerHour: 100,
                          successRate: 1,
                          requirementCosts: [{ itemHrid, count: 1 }],
                          dropRevenues: [],
                      },
                  ]
                : [],
    },
}));
vi.mock('./expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: items }),
        getItemDetails: (hrid) => items[hrid] ?? null,
        getActionDrinkSlots: () => [],
        getInventory: () => [],
        getEquipment: () => new Map(),
        getMarketItemValues: () => ({ version: 1, values: { '/items/orb': { 0: 100_000_000 } } }),
        getCurrentCharacterId: () => 1,
        on: (event, handler) => handlers.set(event, handler),
        off: () => {},
    },
}));

const marketAPI = (await import('../../api/marketplace.js')).default;
const values = await import('../../utils/market-values.js');
const { buyerBacking } = await import('./craft-instead-of-selling.js');
const { liveSellRoutes, clearInsteadCache } = await import('./alchemy-instead-of-buying.js');
// The market API finds the band module on the page, as the built bundles hand it over
globalThis.window = { Toolasha: { Utils: { marketValues: values } } };

const ORB = '/items/orb';
const board = (a, b) => {
    marketAPI.marketData = { [ORB]: { 0: { a, b } }, '/items/charm': { 0: { a: 1000, b: 900 } } };
    clearInsteadCache();
};

beforeEach(() => {
    values._resetMarketValues();
    values.applyMarketValuesMessage({ marketValuesVersion: 1, marketItemValues: { [ORB]: { 0: 100_000_000 } } });
});
afterEach(() => {
    marketAPI.marketData = null;
});
afterAll(() => {
    delete globalThis.window;
});

const STATES = [
    ['ranges on', () => values.adoptStoredRangeState(false, Date.now())],
    ['not known', () => {}],
    ['ranges off', () => values.adoptStoredRangeState(true, Date.now())],
];

describe.each(STATES)('%s', (name, arrange) => {
    const off = name === 'ranges off';
    /** The game's own range for the orb, as an order book message carries it */
    const sendBand = () =>
        handlers.get('market_item_order_books_updated')({
            marketItemOrderBooks: {
                itemHrid: ORB,
                orderBooks: { 0: {} },
                priceBandMins: { 0: 90_000_000 },
                priceBandMaxs: { 0: 111_000_000 },
            },
        });

    test('the sale price the profit uses is what the offer is measured against', () => {
        arrange();
        // A stale ask far above the range is pulled to about 110M for the profit; 95M is 86% of that
        board(500_000_000, 95_000_000);
        expect(buyerBacking(ORB).backed).toBe(!off);
    });

    test('a range only worked out from the value drops no offer', () => {
        arrange();
        board(110_000_000, 5_000_000);
        expect(buyerBacking(ORB)).toEqual({ backed: false, buyersPay: 5_000_000 });
    });

    test('a buy offer under a range the game sent is no buyer', () => {
        arrange();
        // A book with a range says the ranges are on, so this state is then no longer what it was
        sendBand();
        board(110_000_000, 5_000_000);
        // The ordinary read lifts it into the range; the test must not
        expect(marketAPI.getPrice(ORB, 0, { quote: true }).bid).toBeGreaterThan(80_000_000);
        expect(buyerBacking(ORB)).toEqual({ backed: false, buyersPay: null });
    });

    test('a buy offer inside the range is the buyer it says', () => {
        arrange();
        board(105_000_000, 95_000_000);
        expect(buyerBacking(ORB)).toEqual({ backed: true, buyersPay: 95_000_000 });
    });

    test('the alchemy route reads the same offers', () => {
        arrange();
        board(110_000_000, 5_000_000);
        const [route] = liveSellRoutes('/items/charm').routes;
        expect(route).toMatchObject({ actionType: 'transmute', backed: false, buyersPay: 5_000_000 });
        board(105_000_000, 95_000_000);
        expect(liveSellRoutes('/items/charm').routes[0]).toMatchObject({ backed: true, buyersPay: 95_000_000 });
    });
});
