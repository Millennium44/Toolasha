import { describe, test, expect, vi, beforeEach } from 'vitest';

import marketAPI from '../api/marketplace.js';
import { getCustomPrice } from '../features/settings/custom-price-overrides.js';
import config from '../core/config.js';
import {
    isPriceOverridden,
    isPriceEstimated,
    getItemPrice,
    getItemPriceInfo,
    getPriceAgeString,
    getPricingMode,
    withProfitPricingMode,
    getItemPrices,
    getModeBookSellPrice,
} from './market-data.js';

vi.mock('../api/marketplace.js', () => ({
    default: {
        getPrice: vi.fn(),
        getDataAge: vi.fn(),
    },
}));

vi.mock('../core/config.js', () => ({
    default: {
        getSettingValue: vi.fn(),
    },
}));

vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: vi.fn(),
}));

// The game mode and item details the Iron Cow valuation reads; a normal character by default
const character = vi.hoisted(() => ({ gameMode: 'standard', items: {} }));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterGameMode: () => character.gameMode,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 100 }],
        getItemDetails: (hrid) => character.items[hrid] ?? null,
    },
}));

// The reconciler is exercised in its own tests; here it is the thing under control, so a
// test can say "this side came off the order book, that one was filled in from the value map"
const reconciled = vi.hoisted(() => ({ result: null }));
vi.mock('./market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: vi.fn(),
    // A flat ten-gold ladder and a band that clamps nothing, so a test reads the tick off the number
    nextPriceUp: (price) => price + 10,
    nextPriceDown: (price) => price - 10,
    clampToBand: vi.fn((price) => price),
    reconcileBook: (ask, bid) =>
        reconciled.result ?? {
            ask,
            bid,
            askSource: typeof ask === 'number' ? 'book' : null,
            bidSource: typeof bid === 'number' ? 'book' : null,
        },
}));

describe('isPriceOverridden', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    test('returns false for an invalid itemHrid', () => {
        expect(isPriceOverridden(null)).toBe(false);
        expect(isPriceOverridden(undefined)).toBe(false);
        expect(isPriceOverridden(42)).toBe(false);
        expect(getCustomPrice).not.toHaveBeenCalled();
    });

    test('returns true when a custom price override exists', () => {
        getCustomPrice.mockReturnValue(1234);

        expect(isPriceOverridden('/items/cheese', 0, 'sell')).toBe(true);
        expect(getCustomPrice).toHaveBeenCalledWith('/items/cheese', 0, 'sell');
    });

    test('returns false when no override exists', () => {
        getCustomPrice.mockReturnValue(null);

        expect(isPriceOverridden('/items/cheese', 3, 'buy')).toBe(false);
    });

    test('defaults enhancementLevel and side when omitted', () => {
        getCustomPrice.mockReturnValue(null);

        isPriceOverridden('/items/cheese');

        expect(getCustomPrice).toHaveBeenCalledWith('/items/cheese', 0, 'sell');
    });
});

describe('getPriceAgeString', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    test('returns null when no market data has been loaded', () => {
        marketAPI.getDataAge.mockReturnValue(null);

        expect(getPriceAgeString()).toBeNull();
    });

    test('reports data as just updated when under a minute old', () => {
        marketAPI.getDataAge.mockReturnValue(30_000); // 30s

        expect(getPriceAgeString()).toBe('prices updated just now');
    });

    test('reports minutes old for typical cache ages', () => {
        marketAPI.getDataAge.mockReturnValue(4 * 60_000); // 4 minutes

        expect(getPriceAgeString()).toBe('prices 4m old');
    });

    test('a given age is described instead of the current one', () => {
        marketAPI.getDataAge.mockReturnValue(4 * 60_000);

        expect(getPriceAgeString(65 * 60_000)).toBe('prices 1h 5m old');
        expect(getPriceAgeString(null)).toBeNull();
    });

    test('reports hours old once past the hour mark', () => {
        marketAPI.getDataAge.mockReturnValue(2 * 60 * 60_000 + 5 * 60_000); // 2h 5m

        expect(getPriceAgeString()).toBe('prices 2h 5m old');
    });
});

describe('withProfitPricingMode', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        config.getSettingValue.mockReturnValue('optimistic');
    });

    test("pins the profit context's mode for the duration of the call", () => {
        // Optimistic is bid-in/ask-out; conservative is the insta flow
        expect(getPricingMode('profit', 'buy')).toBe('bid');

        withProfitPricingMode('conservative', () => {
            expect(getPricingMode('profit', 'buy')).toBe('ask');
            expect(getPricingMode('profit', 'sell')).toBe('bid');
        });

        expect(getPricingMode('profit', 'buy')).toBe('bid');
    });

    test('restores the previous override rather than clearing it, so nesting works', () => {
        withProfitPricingMode('conservative', () => {
            withProfitPricingMode('patientBuy', () => {
                expect(getPricingMode('profit', 'buy')).toBe('bid');
            });
            expect(getPricingMode('profit', 'buy')).toBe('ask');
        });
    });

    test('a throwing callback still gives the setting back', () => {
        expect(() =>
            withProfitPricingMode('conservative', () => {
                throw new Error('boom');
            })
        ).toThrow('boom');

        expect(getPricingMode('profit', 'buy')).toBe('bid');
    });

    test('leaves other contexts alone', () => {
        config.getSettingValue.mockReturnValue('bid');
        withProfitPricingMode('conservative', () => {
            expect(getPricingMode('networth')).toBe('bid');
        });
    });

    test('returns what the callback returns', () => {
        expect(withProfitPricingMode('conservative', () => 42)).toBe(42);
    });
});

describe('price provenance', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        reconciled.result = null;
        getCustomPrice.mockReturnValue(null);
        config.getSettingValue.mockReturnValue('ask');
    });

    test('an order-book price is reported as one', () => {
        marketAPI.getPrice.mockReturnValue({ ask: 500, bid: 400 });

        expect(getItemPriceInfo('/items/cheese', { mode: 'ask' })).toEqual({
            price: 500,
            source: 'book',
            estimated: false,
        });
        expect(isPriceEstimated('/items/cheese', { mode: 'ask' })).toBe(false);
    });

    test('a side filled in from the official value is marked as an estimate', () => {
        // Since the marketplace patch an item with an empty book is still priced, from the
        // game's value map. Every "no market data" signal downstream stopped firing the day
        // that landed, because the price was no longer null — this is how they get it back.
        marketAPI.getPrice.mockReturnValue({ ask: null, bid: 400 });
        reconciled.result = { ask: 1000, bid: 400, askSource: 'value', bidSource: 'book' };

        expect(getItemPriceInfo('/items/cheese', { mode: 'ask' })).toEqual({
            price: 1000,
            source: 'value',
            estimated: true,
        });
        expect(getItemPriceInfo('/items/cheese', { mode: 'bid' }).estimated).toBe(false);
        expect(isPriceEstimated('/items/cheese', { mode: 'ask' })).toBe(true);
    });

    test('an average is only as solid as its weaker half', () => {
        marketAPI.getPrice.mockReturnValue({ ask: null, bid: 400 });
        reconciled.result = { ask: 1000, bid: 400, askSource: 'value', bidSource: 'book' };

        const info = getItemPriceInfo('/items/cheese', { mode: 'average' });
        expect(info.price).toBe(700);
        expect(info.estimated).toBe(true);
    });

    test('a custom override is neither book nor estimate', () => {
        getCustomPrice.mockReturnValue(1234);

        expect(getItemPriceInfo('/items/cheese', { mode: 'ask' })).toEqual({
            price: 1234,
            source: 'custom',
            estimated: false,
        });
    });

    test('no price at all is null with no source', () => {
        marketAPI.getPrice.mockReturnValue(null);

        expect(getItemPriceInfo('/items/cheese', { mode: 'ask' })).toEqual({
            price: null,
            source: null,
            estimated: false,
        });
        expect(getItemPrice('/items/cheese', { mode: 'ask' })).toBeNull();
    });

    test('getItemPrice still answers with a bare number', () => {
        marketAPI.getPrice.mockReturnValue({ ask: 500, bid: 400 });

        expect(getItemPrice('/items/cheese', { mode: 'bid' })).toBe(400);
    });

    test('an unrecognised pricing mode is unpriced, not the ask and not zero', () => {
        // A mode nobody recognises is a bug; answering it with a plausible number hides
        // the bug behind an invented price that then flows into a profit figure
        marketAPI.getPrice.mockReturnValue({ ask: 500, bid: 400 });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        expect(getItemPrice('/items/cheese', { mode: 'nonsense' })).toBeNull();

        warn.mockRestore();
    });
});

describe('patient +1 tick', () => {
    // The market-values mock is a flat ten-gold ladder: one tick is ±10
    beforeEach(() => {
        vi.clearAllMocks();
        reconciled.result = null;
        getCustomPrice.mockReturnValue(null);
        setting.mode = 'optimistic'; // patient buy at bid, patient sell at ask
        setting.tickBuy = true;
        setting.tickSell = true;
        config.getSettingValue.mockImplementation((key, fallback) => {
            if (key === 'profitCalc_patientTickBuy') return setting.tickBuy;
            if (key === 'profitCalc_patientTickSell') return setting.tickSell;
            return setting.mode ?? fallback;
        });
        marketAPI.getPrice.mockReturnValue({ ask: 500, bid: 400 });
    });
    const setting = { mode: 'optimistic', tickBuy: true, tickSell: true };

    test('a patient buy is one tick above the bid, a patient sell one tick below the ask', () => {
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'buy' })).toBe(410);
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'sell' })).toBe(490);
    });

    test('the buy tick moves patient buys only, leaving patient sells at the ask', () => {
        setting.tickSell = false;
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'buy' })).toBe(410);
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'sell' })).toBe(500);
    });

    test('the sell tick moves patient sells only, leaving patient buys at the bid', () => {
        setting.tickBuy = false;
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'buy' })).toBe(400);
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'sell' })).toBe(490);
    });

    test('instant sides are unchanged', () => {
        setting.mode = 'conservative';
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'buy' })).toBe(500);
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'sell' })).toBe(400);
    });

    test('off, the book prices are used as they stand', () => {
        setting.tickBuy = false;
        setting.tickSell = false;
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'buy' })).toBe(400);
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'sell' })).toBe(500);
    });

    test('an explicit mode asks for that book side exactly, so it is never ticked', () => {
        expect(getItemPrice('/items/cheese', { mode: 'bid', context: 'profit', side: 'buy' })).toBe(400);
        expect(getItemPrice('/items/cheese', { mode: 'ask', context: 'profit', side: 'sell' })).toBe(500);
    });

    test('only the profit context ticks', () => {
        setting.mode = 'bid'; // networth_pricingMode
        expect(getItemPrice('/items/cheese', { context: 'networth', side: 'buy' })).toBe(400);
    });

    test('an estimate from the value map has no queue to jump', () => {
        reconciled.result = { ask: 500, bid: 450, askSource: 'book', bidSource: 'value' };
        const info = getItemPriceInfo('/items/cheese', { context: 'profit', side: 'buy' });
        expect(info).toEqual({ price: 450, source: 'value', estimated: true });
    });

    test('a custom price is left alone', () => {
        getCustomPrice.mockReturnValue(1234);
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'buy' })).toBe(1234);
    });

    test('a one-tick spread prices at the instant fill on both sides', () => {
        // Bid 400 + one tick reaches the 410 ask, and ask 410 - one tick reaches the 400 bid: no queue
        // is left to jump, so each order fills at the other side's price
        marketAPI.getPrice.mockReturnValue({ ask: 410, bid: 400 });
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'buy' })).toBe(410);
        expect(getItemPrice('/items/cheese', { context: 'profit', side: 'sell' })).toBe(400);
    });

    test('the ticked price is re-clamped into the item band', async () => {
        const { clampToBand } = await import('./market-values.js');
        clampToBand.mockImplementationOnce(() => 405);
        expect(getItemPrice('/items/cheese', { enhancementLevel: 2, context: 'profit', side: 'buy' })).toBe(405);
        expect(clampToBand).toHaveBeenCalledWith(410, '/items/cheese', 2, { foreign: false });
    });
});

describe('Iron Cow valuation', () => {
    const setting = { valuation: 'vendor', mode: 'optimistic' };

    beforeEach(() => {
        vi.clearAllMocks();
        reconciled.result = null;
        getCustomPrice.mockReturnValue(null);
        character.gameMode = 'ironcow';
        character.items = {
            '/items/vendor_only': { sellPrice: 40, itemLevel: 1 },
            '/items/coinify_wins': { sellPrice: 100, itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
            '/items/no_value': { sellPrice: 0 },
        };
        setting.valuation = 'vendor';
        config.getSettingValue.mockImplementation((key, fallback) => {
            if (key === 'profitCalc_ironCowValuation') return setting.valuation;
            if (key === 'profitCalc_patientTickBuy' || key === 'profitCalc_patientTickSell') return true;
            return setting.mode ?? fallback;
        });
        marketAPI.getPrice.mockReturnValue({ ask: 500, bid: 400 });
    });

    test("'vendor' gives buy and sell the same vendor price, with no tick", () => {
        const buy = getItemPriceInfo('/items/vendor_only', { context: 'profit', side: 'buy' });
        const sell = getItemPriceInfo('/items/vendor_only', { context: 'profit', side: 'sell' });
        expect(buy).toEqual({ price: 40, source: 'vendor', estimated: false });
        expect(sell).toEqual(buy);
        expect(getItemPrice('/items/vendor_only', { mode: 'ask' })).toBe(40);
    });

    test("'best' gives buy and sell the same coinify value where it beats vendor", () => {
        setting.valuation = 'best';
        const buy = getItemPriceInfo('/items/coinify_wins', { context: 'profit', side: 'buy' });
        const sell = getItemPriceInfo('/items/coinify_wins', { context: 'profit', side: 'sell' });
        expect(buy.source).toBe('coinify');
        expect(buy.price).toBeCloseTo(350);
        expect(sell).toEqual(buy);
    });

    test('a market quote reads the book whatever the valuation setting says', () => {
        expect(getItemPriceInfo('/items/vendor_only', { mode: 'ask', marketQuote: true })).toEqual({
            price: 500,
            source: 'book',
            estimated: false,
        });
    });

    test("'market' prices off the book as before", () => {
        setting.valuation = 'market';
        expect(getItemPriceInfo('/items/vendor_only', { mode: 'ask' })).toEqual({
            price: 500,
            source: 'book',
            estimated: false,
        });
    });

    test('a custom override still wins', () => {
        getCustomPrice.mockReturnValue(1234);
        expect(getItemPriceInfo('/items/vendor_only', { context: 'profit', side: 'sell' })).toEqual({
            price: 1234,
            source: 'custom',
            estimated: false,
        });
    });

    test('coins stay at 1', () => {
        expect(getItemPrice('/items/coin', { context: 'profit', side: 'sell' })).toBe(1);
        expect(getItemPrices('/items/coin')).toMatchObject({ ask: 1, bid: 1, average: 1 });
    });

    test('an item with no vendor price and no coinify output keeps the market price', () => {
        setting.valuation = 'best';
        expect(getItemPriceInfo('/items/no_value', { mode: 'ask' }).source).toBe('book');
    });

    test('getItemPrices carries the valuation on every side', () => {
        expect(getItemPrices('/items/vendor_only')).toEqual({
            ask: 40,
            bid: 40,
            average: 40,
            askEstimated: false,
            bidEstimated: false,
            source: 'vendor',
        });
    });

    test('a normal character ignores the option', () => {
        character.gameMode = 'standard';
        expect(getItemPriceInfo('/items/vendor_only', { mode: 'bid' })).toEqual({
            price: 400,
            source: 'book',
            estimated: false,
        });
        expect(getItemPrices('/items/vendor_only').ask).toBe(500);
    });
});

describe('getItemPrices average', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        reconciled.result = null;
        getCustomPrice.mockReturnValue(null);
    });

    test('a two-sided book averages the two sides', () => {
        marketAPI.getPrice.mockReturnValue({ ask: 120, bid: 80 });
        expect(getItemPrices('/items/thing').average).toBe(100);
    });

    test('a book with no bid averages to the ask, not to half of it', () => {
        // `(ask + null) / 2` coerced null to 0 and quoted 60 for a 120 item
        marketAPI.getPrice.mockReturnValue({ ask: 120, bid: null });
        expect(getItemPrices('/items/thing').average).toBe(120);
    });

    test('a book with no ask averages to the bid', () => {
        marketAPI.getPrice.mockReturnValue({ ask: null, bid: 80 });
        expect(getItemPrices('/items/thing').average).toBe(80);
    });

    test('a book with neither side is no price at all', () => {
        marketAPI.getPrice.mockReturnValue({ ask: null, bid: null });
        expect(getItemPrices('/items/thing')).toBeNull();
    });
});

describe('getModeBookSellPrice', () => {
    // The market-values mock is a flat ten-gold ladder: one tick is +-10
    const setting = { mode: 'conservative', tickSell: false };
    beforeEach(() => {
        vi.clearAllMocks();
        reconciled.result = null;
        character.gameMode = 'standard';
        getCustomPrice.mockReturnValue(null);
        setting.mode = 'conservative';
        setting.tickSell = false;
        config.getSettingValue.mockImplementation((key, fallback) => {
            if (key === 'profitCalc_patientTickSell') return setting.tickSell;
            if (key === 'profitCalc_patientTickBuy') return false;
            return setting.mode ?? fallback;
        });
        marketAPI.getPrice.mockReturnValue({ ask: 500, bid: 400 });
    });

    test.each([
        ['conservative', 400],
        ['patientBuy', 400],
        ['hybrid', 500],
        ['optimistic', 500],
    ])('%s sells into the right side of the book', (mode, expected) => {
        setting.mode = mode;
        expect(getModeBookSellPrice('/items/cheese')).toBe(expected);
    });

    test('the sell tick moves a patient sale one tick down and leaves an instant one alone', () => {
        setting.tickSell = true;
        setting.mode = 'hybrid';
        expect(getModeBookSellPrice('/items/cheese')).toBe(490);
        setting.mode = 'conservative';
        expect(getModeBookSellPrice('/items/cheese')).toBe(400);
    });

    test('a side filled in from the value map is no order, and the other side still answers', () => {
        reconciled.result = { ask: 500, bid: 400, askSource: 'value', bidSource: 'book' };
        setting.mode = 'hybrid';
        expect(getModeBookSellPrice('/items/cheese')).toBeNull();
        setting.mode = 'conservative';
        expect(getModeBookSellPrice('/items/cheese')).toBe(400);
    });

    test('a book missing the side the mode sells on has no price', () => {
        marketAPI.getPrice.mockReturnValue({ ask: null, bid: 400 });
        reconciled.result = { ask: null, bid: 400, askSource: null, bidSource: 'book' };
        setting.mode = 'hybrid';
        expect(getModeBookSellPrice('/items/cheese')).toBeNull();
        setting.mode = 'conservative';
        expect(getModeBookSellPrice('/items/cheese')).toBe(400);
    });

    test('a custom override neither counts nor hides the real order', () => {
        getCustomPrice.mockReturnValue(99);
        expect(getModeBookSellPrice('/items/cheese')).toBe(400);
    });
});
