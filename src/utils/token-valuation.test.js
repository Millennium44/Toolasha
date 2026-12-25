import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    initClientData: null,
    settings: {},
    prices: {},
    sources: {},
    profitSellSide: 'bid',
    testerShop: false,
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getItemDetails: (hrid) => game.initClientData?.itemDetailMap?.[hrid] ?? null,
        getSkills: () => [],
    },
}));
vi.mock('./tester-shop.js', () => ({ testerShopEnabled: () => game.testerShop === true }));
vi.mock('../core/config.js', () => ({
    default: { getSettingValue: (key, fallback) => game.settings[key] ?? fallback },
}));
// Prices go through getItemPrice, so a user's custom overrides count — reading the raw
// order book (which the dungeon token valuation used to do) skips them entirely
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, { mode, context } = {}) =>
        game.prices[hrid]?.[mode ?? (context === 'profit' ? game.profitSellSide : undefined)] ?? null,
    getItemPriceInfo: (hrid, { mode } = {}) => {
        const price = game.prices[hrid]?.[mode] ?? null;
        return {
            price,
            source: price === null ? null : (game.sources[hrid] ?? 'book'),
            estimated: Boolean(game.estimatedHrids?.has(hrid) || game.estimatedHrids?.has(`${hrid}@${mode}`)),
        };
    },
    getItemPrices: (hrid) => game.prices[hrid] ?? null,
    // The raw book on the side the mode sells on: a custom or estimated figure is no order
    getModeBookSellPrice: (hrid) =>
        game.sources[hrid] === 'custom' ? null : (game.prices[hrid]?.[game.profitSellSide] ?? null),
}));

const {
    labyrinthTokenValue,
    labyrinthTokenValueDetail,
    labyrinthRewardValue,
    MODE_BOOK_SELL,
    shopPurchasePrice,
    shopPurchasePriceByMode,
    calculateDungeonTokenValue,
    calculateDungeonTokenValueDetail,
    calculateLabyrinthTokenValueDetail,
    calculateLabyrinthItemValue,
    LABYRINTH_VALUED_HRIDS,
} = await import('./token-valuation.js');
const { MARKET_TAX } = await import('./profit-constants.js');
const { nextPriceDown } = await import('./market-values.js');

/**
 * A shop where an essence is the best conversion and a scroll is the reward
 * nobody can sell — which is the case that matters, since an unsellable reward
 * is exactly what a market-only reading drops on the floor.
 */
const shopMap = {
    essence: { itemHrid: '/items/essence', cost: { count: 1 }, outputCount: 10 },
    cheese: { itemHrid: '/items/cheese', cost: { count: 1 }, outputCount: 1 },
    scroll: { itemHrid: '/items/seal_of_damage', cost: { count: 30 }, outputCount: 1 },
};

const priceOf = (hrid) => ({ '/items/essence': 1000, '/items/cheese': 500 })[hrid] ?? null;

describe('labyrinthTokenValue', () => {
    test('the best conversion the shop offers', () => {
        // Ten essences at 1,000 for one token beats one cheese at 500
        expect(labyrinthTokenValue(shopMap, priceOf)).toBe(10_000);
    });

    test('an unsellable shop line cannot set the price', () => {
        // Otherwise a token prices at nothing and every reward follows it down
        expect(labyrinthTokenValue({ scroll: shopMap.scroll }, priceOf)).toBe(0);
    });

    test('nothing priced is nothing rather than a crash', () => {
        expect(labyrinthTokenValue({}, priceOf)).toBe(0);
        expect(labyrinthTokenValue(null, priceOf)).toBe(0);
    });
});

describe('labyrinthTokenValueDetail', () => {
    test('names the shop line that produced the best conversion', () => {
        expect(labyrinthTokenValueDetail(shopMap, priceOf)).toEqual({ value: 10_000, itemHrid: '/items/essence' });
    });

    test('null when nothing in the shop is priced', () => {
        expect(labyrinthTokenValueDetail({ scroll: shopMap.scroll }, priceOf)).toBeNull();
        expect(labyrinthTokenValueDetail({}, priceOf)).toBeNull();
        expect(labyrinthTokenValueDetail(null, priceOf)).toBeNull();
    });
});

describe('labyrinthRewardValue', () => {
    test('a scroll is worth the tokens it costs', () => {
        // 30 tokens at 10,000 each
        expect(labyrinthRewardValue('/items/seal_of_damage', shopMap, priceOf)).toBe(300_000);
    });

    test('a line that hands over several splits the cost between them', () => {
        expect(labyrinthRewardValue('/items/essence', shopMap, priceOf)).toBe(1000);
    });

    test('something the labyrinth does not sell is not a labyrinth reward', () => {
        expect(labyrinthRewardValue('/items/cheese_sword', shopMap, priceOf)).toBeNull();
    });

    test('an unpriced shop leaves the reward unvalued rather than free', () => {
        expect(labyrinthRewardValue('/items/seal_of_damage', shopMap, () => null)).toBeNull();
    });
});

describe('shopPurchasePrice', () => {
    // A cape is never listed. It drops, or it is bought for tokens — so the
    // shop is the only thing that can price one.
    const shop = {
        cape: { itemHrid: '/items/cape', costs: [{ itemHrid: '/items/token', count: 10 }] },
        sword: { itemHrid: '/items/sword', costs: [{ itemHrid: '/items/token', count: 20 }] },
    };
    const priceOf = (hrid) => ({ '/items/sword': 100_000_000 })[hrid] || 0;

    test('a token is worth the best line in its own shop', () => {
        // 100M over 20 tokens is 5M each, so ten of them is 50M
        expect(shopPurchasePrice('/items/cape', [shop], priceOf)).toBe(50_000_000);
    });

    test('coins are counted at face value', () => {
        const coinShop = { thing: { itemHrid: '/items/thing', costs: [{ itemHrid: '/items/coin', count: 250_000 }] } };
        expect(shopPurchasePrice('/items/thing', [coinShop], priceOf)).toBe(250_000);
    });

    test('a line that buys several splits the price between them', () => {
        const bulk = {
            pack: { itemHrid: '/items/thing', outputCount: 5, costs: [{ itemHrid: '/items/coin', count: 500 }] },
        };
        expect(shopPurchasePrice('/items/thing', [bulk], priceOf)).toBe(100);
    });

    test('the labyrinth shop spells its cost differently and is still read', () => {
        const labyrinth = {
            scroll: { itemHrid: '/items/scroll', cost: { itemHrid: '/items/coin', count: 900 } },
        };
        expect(shopPurchasePrice('/items/scroll', [labyrinth], priceOf)).toBe(900);
    });

    test('a currency nothing prices makes the line unpriced rather than free', () => {
        const orphan = { cape: { itemHrid: '/items/cape', costs: [{ itemHrid: '/items/token', count: 10 }] } };
        expect(shopPurchasePrice('/items/cape', [orphan], priceOf)).toBeNull();
    });

    test('nothing sells it', () => {
        expect(shopPurchasePrice('/items/nowhere', [shop], priceOf)).toBeNull();
    });
});

describe('calculateDungeonTokenValue', () => {
    const TOKEN = '/items/chimerical_token';

    beforeEach(() => {
        game.settings = {};
        game.sources = {};
        game.prices = {
            '/items/cape': { ask: 1000, bid: 900 },
            '/items/chimerical_essence': { ask: 200, bid: 180 },
        };
        game.initClientData = {
            shopItemDetailMap: {
                cape: { itemHrid: '/items/cape', costs: [{ itemHrid: TOKEN, count: 10 }] },
            },
        };
    });

    test('a token is worth the best line its own shop offers', () => {
        // Hybrid is the default (matching the schema and every other call site), so the ask: 1000 / 10
        expect(calculateDungeonTokenValue(TOKEN)).toBe(100);
    });

    test('the token cost is found wherever it sits in the costs array', () => {
        // It used to be read from costs[0] only, so a line that listed coins first was
        // priced as though its first cost were the token
        game.initClientData.shopItemDetailMap.cape.costs = [{ itemHrid: TOKEN, count: 10 }];
        expect(calculateDungeonTokenValue(TOKEN)).toBe(100);

        // (the game's maps are replaced whole on a new init_client_data, never edited, and lookups are cached per map)
        game.initClientData.shopItemDetailMap = {
            cape: {
                itemHrid: '/items/cape',
                costs: [
                    { itemHrid: '/items/other_token', count: 3 },
                    { itemHrid: TOKEN, count: 10 },
                ],
            },
        };
        // Two currencies say nothing clean about what one token alone is worth, so the
        // line is skipped and the essence fallback speaks instead
        expect(calculateDungeonTokenValue(TOKEN)).toBe(200);
    });

    test('a line that hands over several is counted as several', () => {
        game.initClientData.shopItemDetailMap.cape.outputCount = 3;
        expect(calculateDungeonTokenValue(TOKEN)).toBe(300); // 3 × 1000 / 10
    });

    test('the pricing mode picks the side, and respecting it can be turned off', () => {
        game.settings.profitCalc_pricingMode = 'hybrid';
        expect(calculateDungeonTokenValue(TOKEN)).toBe(100); // ask: 1000 / 10

        game.settings.expectedValue_respectPricingMode = false;
        expect(calculateDungeonTokenValue(TOKEN)).toBe(90); // back to the bid
    });

    test('false in place of the respect key pins the bid whatever the settings say', () => {
        game.settings.profitCalc_pricingMode = 'optimistic';
        game.settings.expectedValue_respectPricingMode = true;
        expect(calculateDungeonTokenValue(TOKEN)).toBe(100); // the setting would take the ask
        expect(calculateDungeonTokenValue(TOKEN, 'profitCalc_pricingMode', false)).toBe(90);
    });

    test('the instant-sale pin reads the raw book: a custom override neither counts nor hides the bid', () => {
        game.sources['/items/cape'] = 'custom';
        // The override is ignored and the cape's real bid (900 / 10) still prices the token
        expect(calculateDungeonTokenValue(TOKEN, 'profitCalc_pricingMode', false)).toBe(90);
        // With no book bid on the cape, the essence's bid is the fallback
        game.prices['/items/cape'] = { ask: 1000, bid: null };
        expect(calculateDungeonTokenValue(TOKEN, 'profitCalc_pricingMode', false)).toBe(180);
    });

    test('the mode-book pin reads the order on the side the mode sells on, and a custom price is no order', () => {
        game.settings.profitCalc_pricingMode = 'optimistic';
        game.profitSellSide = 'ask';
        expect(calculateDungeonTokenValue(TOKEN, 'profitCalc_pricingMode', MODE_BOOK_SELL)).toBe(100);
        game.profitSellSide = 'bid';
        expect(calculateDungeonTokenValue(TOKEN, 'profitCalc_pricingMode', MODE_BOOK_SELL)).toBe(90);
        // With the cape's order gone from that side, the essence's order speaks instead; a custom cape never does
        game.profitSellSide = 'ask';
        game.sources['/items/cape'] = 'custom';
        expect(calculateDungeonTokenValue(TOKEN, 'profitCalc_pricingMode', MODE_BOOK_SELL)).toBe(200);
        // Nothing real to sell into on that side: no figure, not a guess
        game.prices['/items/chimerical_essence'] = { ask: null, bid: 1 };
        expect(calculateDungeonTokenValue(TOKEN, 'profitCalc_pricingMode', MODE_BOOK_SELL)).toBeNull();
    });

    describe('patient +1 tick', () => {
        test('following the global mode, a sale at the ask steps one tick down', () => {
            game.settings.profitCalc_pricingMode = 'hybrid';
            game.settings.profitCalc_patientTickSell = true;
            expect(calculateDungeonTokenValue(TOKEN)).toBeCloseTo(nextPriceDown(1000) / 10, 10);
        });

        test('a token is sold, so the buy tick alone leaves the ask exact', () => {
            game.settings.profitCalc_pricingMode = 'hybrid';
            game.settings.profitCalc_patientTickBuy = true;
            expect(calculateDungeonTokenValue(TOKEN)).toBe(100);
        });

        test('the instant side the global mode picks is never moved', () => {
            game.settings.profitCalc_pricingMode = 'conservative';
            game.settings.profitCalc_patientTickSell = true;
            expect(calculateDungeonTokenValue(TOKEN)).toBe(90);
        });

        test('with respect switched off the bid is an exact side and stays put', () => {
            game.settings.profitCalc_pricingMode = 'hybrid';
            game.settings.profitCalc_patientTickSell = true;
            game.settings.expectedValue_respectPricingMode = false;
            expect(calculateDungeonTokenValue(TOKEN)).toBe(90);
        });

        test('with the tick off the ask is exact', () => {
            game.settings.profitCalc_pricingMode = 'hybrid';
            game.settings.profitCalc_patientTickSell = false;
            expect(calculateDungeonTokenValue(TOKEN)).toBe(100);
        });

        test('a custom price has no queue to jump', () => {
            game.settings.profitCalc_pricingMode = 'hybrid';
            game.settings.profitCalc_patientTickSell = true;
            game.sources['/items/cape'] = 'custom';
            expect(calculateDungeonTokenValue(TOKEN)).toBe(100);
        });
    });

    test('nothing priceable in the shop falls back to the essence', () => {
        game.prices['/items/cape'] = { ask: 0, bid: 0 };
        expect(calculateDungeonTokenValue(TOKEN)).toBe(200);
    });

    test('nothing priceable at all is null rather than zero', () => {
        game.prices = {};
        expect(calculateDungeonTokenValue(TOKEN)).toBeNull();
    });

    test('no game data is null', () => {
        game.initClientData = null;
        expect(calculateDungeonTokenValue(TOKEN)).toBeNull();
    });
});

describe('calculateLabyrinthTokenValueDetail', () => {
    const labyrinthShop = {
        lodestone: { itemHrid: '/items/pathseeker_lodestone', cost: { count: 20 }, outputCount: 1 },
        essence: { itemHrid: '/items/labyrinth_essence', cost: { count: 1 }, outputCount: 10 },
        seal: { itemHrid: '/items/seal_of_gathering', cost: { count: 30 }, outputCount: 1 },
    };

    beforeEach(() => {
        game.settings = {};
        game.sources = {};
        game.initClientData = { labyrinthShopItemDetailMap: labyrinthShop };
        game.prices = {
            '/items/pathseeker_lodestone': { ask: 140_000, bid: 120_000 },
            '/items/labyrinth_essence': { ask: 500, bid: 400 },
        };
    });

    test("is the tooltip's best Gold/Token under the default mode: the ask, times output, over the cost", () => {
        // The tooltip's table: lodestone 140,000 / 20 = 7,000; essence 500 × 10 / 1 = 5,000
        const tooltipBest = Math.max(
            ...Object.values(labyrinthShop)
                .filter((line) => game.prices[line.itemHrid]?.ask > 0)
                .map((line) => (game.prices[line.itemHrid].ask * (line.outputCount || 1)) / line.cost.count)
        );

        const detail = calculateLabyrinthTokenValueDetail('profitCalc_pricingMode', null);
        expect(detail).toEqual({ value: 7000, itemHrid: '/items/pathseeker_lodestone', estimated: false });
        expect(detail.value).toBe(tooltipBest);
    });

    test('follows the pricing mode the dungeon tokens follow', () => {
        game.settings.profitCalc_pricingMode = 'conservative';
        expect(calculateLabyrinthTokenValueDetail('profitCalc_pricingMode', null)).toEqual({
            value: 6000,
            itemHrid: '/items/pathseeker_lodestone',
            estimated: false,
        });
    });

    test('null without the shop or without a priced line', () => {
        game.prices = {};
        expect(calculateLabyrinthTokenValueDetail('profitCalc_pricingMode', null)).toBeNull();
        game.initClientData = {};
        expect(calculateLabyrinthTokenValueDetail('profitCalc_pricingMode', null)).toBeNull();
    });
});

describe('calculateDungeonTokenValueDetail', () => {
    beforeEach(() => {
        game.settings = {};
        game.sources = {};
        game.initClientData = {
            shopItemDetailMap: {
                cape: { itemHrid: '/items/cape', costs: [{ itemHrid: '/items/chimerical_token', count: 100 }] },
            },
        };
        game.prices = {
            '/items/cape': { ask: 50_000, bid: 40_000 },
            '/items/chimerical_essence': { ask: 80, bid: 70 },
        };
    });

    test('names the shop line, and agrees with calculateDungeonTokenValue', () => {
        const detail = calculateDungeonTokenValueDetail('/items/chimerical_token', 'profitCalc_pricingMode', null);
        expect(detail).toEqual({ value: 500, itemHrid: '/items/cape', via: 'shop', estimated: false });
        expect(calculateDungeonTokenValue('/items/chimerical_token', 'profitCalc_pricingMode', null)).toBe(500);
    });

    test('flags the figure as estimated when the shop item is priced from the value map', () => {
        game.estimatedHrids = new Set(['/items/cape']);
        try {
            expect(calculateDungeonTokenValueDetail('/items/chimerical_token', 'profitCalc_pricingMode', null)).toEqual(
                {
                    value: 500,
                    itemHrid: '/items/cape',
                    via: 'shop',
                    estimated: true,
                }
            );
            // an instant sale reads real bids only, so it is never an estimate
            expect(
                calculateDungeonTokenValueDetail('/items/chimerical_token', 'profitCalc_pricingMode', false)?.estimated
            ).not.toBe(true);
        } finally {
            game.estimatedHrids = null;
        }
    });

    describe('realFirst, for a token inside a chest', () => {
        const TOKEN = '/items/chimerical_token';
        const line = (itemHrid, count, more = {}) => ({ itemHrid, costs: [{ itemHrid: TOKEN, count }], ...more });
        const detail = (settings = {}, options = { realFirst: true }) => {
            game.settings = settings;
            return calculateDungeonTokenValueDetail(
                TOKEN,
                'profitCalc_pricingMode',
                'expectedValue_respectPricingMode',
                null,
                options
            );
        };

        beforeEach(() => {
            game.initClientData.shopItemDetailMap = {
                talon: line('/items/griffin_talon', 3000),
                leather: line('/items/griffin_leather', 600),
                antler: line('/items/jackalope_antler', 1200, { outputCount: 2 }),
                // Paid for with something else too, so it prices no token
                mixed: {
                    itemHrid: '/items/mixed',
                    costs: [
                        { itemHrid: TOKEN, count: 1 },
                        { itemHrid: '/items/coin', count: 1 },
                    ],
                },
                essence: line('/items/chimerical_essence', 1),
            };
            game.prices = {
                '/items/griffin_talon': { ask: 9_000_000, bid: 6_000_000 },
                '/items/griffin_leather': { ask: 1_500_000, bid: 900_000 },
                '/items/jackalope_antler': { ask: 1_200_000, bid: 1_080_000 },
                '/items/mixed': { ask: 9_000_000, bid: 9_000_000 },
                '/items/chimerical_essence': { ask: 80, bid: 70 },
            };
        });
        afterEach(() => {
            game.estimatedHrids = null;
        });

        test('the best really priced line wins over a better guessed one', () => {
            game.estimatedHrids = new Set(['/items/griffin_talon']);
            // 1.5M / 600 against two antlers at 1.2M / 1,200 = 2,000
            expect(detail()).toEqual({
                value: 2500,
                itemHrid: '/items/griffin_leather',
                via: 'shop',
                estimated: false,
            });
            // Without it, the guess stands and says so, as a held token shows
            expect(detail({}, {})).toMatchObject({ value: 3000, estimated: true });
        });

        test('real means real on the side the pricing mode sells on', () => {
            // The leather has a seller but no buyer: only its bid is a guess
            game.estimatedHrids = new Set(['/items/griffin_talon', '/items/griffin_leather@bid']);
            expect(detail({ profitCalc_pricingMode: 'conservative' })).toMatchObject({
                value: 1800,
                itemHrid: '/items/jackalope_antler',
                estimated: false,
            });
            expect(detail({ profitCalc_pricingMode: 'hybrid' }).itemHrid).toBe('/items/griffin_leather');
            expect(detail({ expectedValue_respectPricingMode: false }).itemHrid).toBe('/items/jackalope_antler');
        });

        test('a really priced best line is untouched by guesses below it', () => {
            game.estimatedHrids = new Set(['/items/griffin_leather', '/items/chimerical_essence']);
            expect(detail()).toMatchObject({ value: 3000, itemHrid: '/items/griffin_talon', estimated: false });
        });

        test('with no really priced line the guess stands, marked', () => {
            game.estimatedHrids = new Set(Object.keys(game.prices));
            expect(detail()).toMatchObject({ value: 3000, itemHrid: '/items/griffin_talon', estimated: true });
        });
    });

    test('flags the essence fallback as estimated when the essence price is a stand-in', () => {
        delete game.prices['/items/cape'];
        game.estimatedHrids = new Set(['/items/chimerical_essence']);
        try {
            expect(
                calculateDungeonTokenValueDetail('/items/chimerical_token', 'profitCalc_pricingMode', null)?.estimated
            ).toBe(true);
        } finally {
            game.estimatedHrids = null;
        }
    });

    test('says so when the essence is what prices the token', () => {
        delete game.prices['/items/cape'];
        expect(calculateDungeonTokenValueDetail('/items/chimerical_token', 'profitCalc_pricingMode', null)).toEqual({
            value: 80,
            itemHrid: '/items/chimerical_essence',
            via: 'essence',
            estimated: false,
        });
    });
});

describe('shopPurchasePriceByMode', () => {
    const shops = [
        {
            cape: { itemHrid: '/items/cape', costs: [{ itemHrid: '/items/sinister_token', count: 100 }] },
            cheese: { itemHrid: '/items/cheese', costs: [{ itemHrid: '/items/sinister_token', count: 10 }] },
        },
    ];

    beforeEach(() => {
        game.initClientData = { shopItemDetailMap: shops[0] };
        game.prices = { '/items/cheese': { ask: 1000, bid: 400 } };
        game.sources = {};
        game.settings = {};
    });

    test('a dungeon token follows the pricing mode: Hybrid at the ask, Conservative at the bid', () => {
        game.settings = { profitCalc_pricingMode: 'hybrid' };
        expect(shopPurchasePriceByMode('/items/cape', shops)).toBe(10_000);
        game.settings = { profitCalc_pricingMode: 'conservative' };
        expect(shopPurchasePriceByMode('/items/cape', shops)).toBe(4_000);
        game.settings = { profitCalc_pricingMode: 'patientBuy' };
        expect(shopPurchasePriceByMode('/items/cape', shops)).toBe(4_000);
    });

    test('a token nothing prices leaves the piece unpriced, not free', () => {
        game.prices = {};
        expect(shopPurchasePriceByMode('/items/cape', shops)).toBeNull();
    });
});

describe('shop line indexes', () => {
    const TOKEN = '/items/chimerical_token';
    const OTHER = '/items/sinister_token';

    test('shopPurchasePrice keeps first-match order with duplicate lines, falls through maps, and scans each map once', () => {
        const dup = {
            first: { itemHrid: '/items/cape', costs: [{ itemHrid: '/items/coin', count: 5 }] },
            second: { itemHrid: '/items/cape', costs: [{ itemHrid: '/items/coin', count: 99 }] },
        };
        const unpriced = { only: { itemHrid: '/items/hat', costs: [{ itemHrid: '/items/mystery', count: 1 }] } };
        const tokenMap = {
            a: { itemHrid: '/items/hat', costs: [{ itemHrid: TOKEN, count: 4 }] },
            b: { itemHrid: '/items/gem', outputCount: 2, costs: [{ itemHrid: TOKEN, count: 2 }] },
            c: { itemHrid: '/items/hat', costs: [{ itemHrid: OTHER, count: 4 }] },
            n: null,
        };
        const price = (hrid) => ({ [TOKEN]: 10, '/items/gem': 100 })[hrid] ?? null;
        expect(shopPurchasePrice('/items/cape', [dup], price)).toBe(5);
        // the first map cannot price the hat, so the second answers, through the token's own price
        expect(shopPurchasePrice('/items/hat', [unpriced, tokenMap], price)).toBe(40);
        expect(shopPurchasePrice('/items/none', [dup, tokenMap], price)).toBeNull();

        const spy = vi.spyOn(Object, 'values');
        for (let i = 0; i < 20; i++) shopPurchasePrice('/items/hat', [unpriced, tokenMap], price);
        const scans = spy.mock.calls.filter((c) => c[0] === unpriced || c[0] === tokenMap).length;
        spy.mockRestore();
        expect(scans).toBe(0);
    });

    test('a token valuation does not rescan the shop per call and ties keep the earlier line', () => {
        const shop = {
            x: { itemHrid: '/items/x', costs: [{ itemHrid: TOKEN, count: 10 }] },
            y: { itemHrid: '/items/y', costs: [{ itemHrid: TOKEN, count: 10 }] },
            z: {
                itemHrid: '/items/z',
                costs: [
                    { itemHrid: TOKEN, count: 1 },
                    { itemHrid: OTHER, count: 1 },
                ],
            },
        };
        game.initClientData = { shopItemDetailMap: shop };
        game.prices = {
            '/items/x': { ask: 1000, bid: 900 },
            '/items/y': { ask: 1000, bid: 900 },
            '/items/z': { ask: 99999, bid: 1 },
        };
        const first = calculateDungeonTokenValueDetail(TOKEN);
        expect(first).toEqual({ value: 100, itemHrid: '/items/x', via: 'shop', estimated: false });
        const spy = vi.spyOn(Object, 'values');
        for (let i = 0; i < 20; i++) calculateDungeonTokenValueDetail(TOKEN);
        const scans = spy.mock.calls.filter((c) => c[0] === shop).length;
        spy.mockRestore();
        expect(scans).toBe(0);
    });
});

describe('shopPurchasePrice and the Tester tab', () => {
    // The test server's Tester tab sells unlisted gear (talisman belts) for flat coins. That is not a
    // price anyone can buy at on the market, so it must not stand in as an acquisition cost
    const tester = {
        '/shop_items/test/small_talisman_belt': {
            hrid: '/shop_items/test/small_talisman_belt',
            category: '/shop_categories/tester',
            itemHrid: '/items/small_talisman_belt',
            costs: [{ itemHrid: '/items/coin', count: 1_000_000 }],
        },
    };

    test('an item only the Tester tab sells is unpriced while Tester pricing is off', () => {
        expect(shopPurchasePrice('/items/small_talisman_belt', [tester], () => 1)).toBeNull();
    });

    test('with Tester pricing on, the Tester line prices an item no other shop sells', () => {
        game.testerShop = true;
        try {
            expect(shopPurchasePrice('/items/small_talisman_belt', [tester], () => 1)).toBe(1_000_000);
        } finally {
            game.testerShop = false;
        }
    });

    test('a real shop line wins over a Tester line for the same item', () => {
        const shop = {
            ...tester,
            '/shop_items/general/small_talisman_belt': {
                hrid: '/shop_items/general/small_talisman_belt',
                category: '/shop_categories/general',
                itemHrid: '/items/small_talisman_belt',
                costs: [{ itemHrid: '/items/coin', count: 7_000_000 }],
            },
        };
        expect(shopPurchasePrice('/items/small_talisman_belt', [shop], () => 1)).toBe(7_000_000);
    });
});

describe('calculateLabyrinthItemValue', () => {
    // Shop lines as the code reads them: { itemHrid, cost: { count: tokens }, outputCount }
    const labyrinthShop = {
        lodestone: { itemHrid: '/items/pathseeker_lodestone', cost: { count: 20 }, outputCount: 1 },
        seal: { itemHrid: '/items/seal_of_gathering', cost: { count: 30 }, outputCount: 1 },
    };

    // The seal's alchemy data as the game has it
    const sealDetails = {
        alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: '/items/labyrinth_token', count: 5 }] },
    };
    /** 5 tokens of 7,000 after tax at 60%, less the 50-coin fee */
    const SEAL_VALUE = 5 * 7000 * (1 - MARKET_TAX) * 0.6 - 50;

    beforeEach(() => {
        game.settings = {};
        game.sources = {};
        game.initClientData = {
            labyrinthShopItemDetailMap: labyrinthShop,
            itemDetailMap: {
                '/items/pathseeker_lodestone': { isTradable: true },
                '/items/seal_of_gathering': sealDetails,
                '/items/seal_of_damage': sealDetails,
            },
        };
        game.prices = { '/items/pathseeker_lodestone': { ask: 140_000, bid: 120_000 } };
    });

    test('covers the token and all twelve seals', () => {
        expect(LABYRINTH_VALUED_HRIDS.size).toBe(13);
        expect(LABYRINTH_VALUED_HRIDS.has('/items/labyrinth_token')).toBe(true);
        expect(LABYRINTH_VALUED_HRIDS.has('/items/seal_of_wisdom')).toBe(true);
    });

    test('a token is the best shop gold per token, a seal what decomposing it returns', () => {
        expect(calculateLabyrinthItemValue('/items/labyrinth_token')).toMatchObject({ value: 7000, tokens: 1 });
        const seal = calculateLabyrinthItemValue('/items/seal_of_gathering');
        expect(seal).toMatchObject({ tokens: 5, successRate: 0.6, coinCost: 50, estimated: false });
        expect(seal.value).toBeCloseTo(SEAL_VALUE);
    });

    test('what the shop charges for a seal does not change its worth', () => {
        labyrinthShop.seal.cost.count = 45;
        try {
            expect(calculateLabyrinthItemValue('/items/seal_of_gathering').value).toBeCloseTo(SEAL_VALUE);
        } finally {
            labyrinthShop.seal.cost.count = 30;
        }
    });

    test('a custom price on an untradable shop line sets no seal value', () => {
        game.prices['/items/seal_of_gathering'] = { ask: 90_000_000, bid: 90_000_000 };
        expect(calculateLabyrinthItemValue('/items/seal_of_gathering').value).toBeCloseTo(SEAL_VALUE);
    });

    test('a token too cheap to cover the fee leaves a seal worth 0, never less', () => {
        game.prices['/items/pathseeker_lodestone'] = { ask: 200, bid: 200 };
        expect(calculateLabyrinthItemValue('/items/seal_of_gathering').value).toBe(0);
    });

    test('null for any other item and when the shop prices nothing', () => {
        expect(calculateLabyrinthItemValue('/items/cheese')).toBeNull();
        game.prices = {};
        expect(calculateLabyrinthItemValue('/items/labyrinth_token')).toBeNull();
        expect(calculateLabyrinthItemValue('/items/seal_of_gathering')).toBeNull();
    });
});
