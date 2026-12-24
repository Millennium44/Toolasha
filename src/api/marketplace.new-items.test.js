import { describe, expect, test, vi } from 'vitest';

// Read off the live server on 2026-12-24 at 20:06Z, hours after a patch added these items
const ITEMS = [
    // item, official value, ask, bid, average paid, number sold
    ['ancient_lumber', 373560, 216800, 215200, 216800, 5261],
    ['ancient_log', 123640, 89400, 83100, 84963, 20381],
    ['ethereal_fabric', 336600, 249000, 239200, 247717, 10133],
    ['ethereal_fiber', 128920, 106000, 102800, 106695, 29825],
    ['eternal_cheese', 278300, 232800, 224800, 245191, 9636],
    ['eternal_milk', 121880, 98800, 98000, 99114, 26499],
    ['dragon_scale_coffee', 130680, 89700, 78900, 89576, 854],
    ['dragon_leather', 72545, 104800, 90400, 100914, 11670],
];

vi.mock('../core/data-manager.js', () => ({
    default: {
        getMarketItemValues: () => ({
            marketValuesVersion: 1,
            marketItemValues: Object.fromEntries(ITEMS.map(([id, value]) => [`/items/${id}`, { 0: value }])),
        }),
        getItemDetails: () => null,
        on: () => {},
    },
}));

import marketAPI from './marketplace.js';
import * as marketValues from '../utils/market-values.js';

describe('items new to the market, with the real value map and bands', () => {
    test.each(ITEMS)('%s keeps the prices in the market file', (id, value, ask, bid, p, v) => {
        // The band module is late-bound off window, as on the page
        vi.stubGlobal('window', { Toolasha: { Utils: { marketValues } } });
        marketAPI.marketData = { [`/items/${id}`]: { 0: { a: ask, b: bid, p, v } } };
        marketAPI.lastFetchTimestamp = Date.now();
        marketAPI.pricePatchs = {};

        expect(marketAPI.getPrice(`/items/${id}`, 0)).toEqual({ ask, bid });
    });
});
