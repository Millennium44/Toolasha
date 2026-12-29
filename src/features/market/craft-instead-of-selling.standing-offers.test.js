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
        on: () => {},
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

    test('a stale low buy offer is no buyer at the range edge', () => {
        arrange();
        board(110_000_000, 5_000_000);
        // The ordinary read lifts it into the range; the test must not
        if (!off) expect(marketAPI.getPrice(ORB, 0, { quote: true }).bid).toBeGreaterThan(80_000_000);
        expect(buyerBacking(ORB)).toEqual({ backed: false, buyersPay: off ? 5_000_000 : null });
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
        expect(route).toMatchObject({ actionType: 'transmute', backed: false, buyersPay: off ? 5_000_000 : 0 });
        board(105_000_000, 95_000_000);
        expect(liveSellRoutes('/items/charm').routes[0]).toMatchObject({ backed: true, buyersPay: 95_000_000 });
    });
});
