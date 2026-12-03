/**
 * Pricing a guild token through the credit exchange.
 *
 * Two conversions deep and both of them fallible, so what is worth asserting is
 * mostly the failures: an exchange rate the client does not publish, a credit
 * with no item converting into it, a setting turned off. Each of those must come
 * back as "no value" rather than as a zero, because a zero would rank a shrine
 * level's tokens as free — which is the bug this file exists to fix.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    clientData: {},
    prices: {},
    settings: {},
    captured: [],
    hydrated: 0,
    hydrateFails: false,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => game.clientData },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (itemHrid, { mode } = {}) => game.prices[itemHrid]?.[mode] ?? 0,
    getItemPriceInfo: (itemHrid, { mode, context } = {}) => {
        // A context stands for the player's own Buy side, which these tests fix at the bid
        const price = game.prices[itemHrid]?.[context ? 'bid' : mode] ?? 0;
        return { price, source: price > 0 ? 'book' : null, estimated: false };
    },
}));
vi.mock('./guild-token-exchange-capture.js', () => ({
    GUILD_TOKEN_EXCHANGE_EVENT: 'toolasha:guild-token-exchange-changed',
    capturedTokenExchanges: () => game.captured,
    hydrateCapturedTokenExchanges: vi.fn(async () => {
        if (game.hydrateFails) throw new Error('storage closed');
        game.hydrated += 1;
    }),
}));

const {
    DEFAULT_TOKEN_CREDIT_RATE,
    collectTokenExchangeDebug,
    describeGuildTokenGold,
    exchangesFromClientData,
    explainGuildTokenValue,
    formatTokenExchangeReport,
    hydrateTokenExchangeCaptures,
    goldPerGuildToken,
    readTokenCreditExchange,
    tokenExchangeOptions,
    tokenExchangeSummaryLine,
} = await import('./guild-token-value.js');

/** A credit obtainable for 10 bronze bars, which cost 100 (ask) / 90 (bid) each */
function creditsFromBronze() {
    return {
        '/items/bronze_bar': {
            name: 'Bronze Bar',
            guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 10, creditCount: 1 }],
        },
    };
}

beforeEach(() => {
    game.clientData = {};
    game.settings = {};
    game.captured = [];
    game.hydrated = 0;
    game.hydrateFails = false;
    game.prices = { '/items/bronze_bar': { ask: 100, bid: 90 } };
});

/**
 * Two credit colors: green, cheap at 100g each, and gold, dear at 5,000g each.
 * @returns {Object} An itemDetailMap
 */
function twoCreditColors() {
    return {
        '/items/bronze_bar': {
            name: 'Bronze Bar',
            guildCreditConversions: [{ creditItemHrid: '/items/green_guild_credit', itemCount: 1, creditCount: 1 }],
        },
        '/items/gold_bar': {
            name: 'Gold Bar',
            guildCreditConversions: [{ creditItemHrid: '/items/gold_guild_credit', itemCount: 1, creditCount: 1 }],
        },
        '/items/green_guild_credit': { name: 'Green Guild Credit' },
        '/items/gold_guild_credit': { name: 'Gold Guild Credit' },
    };
}

describe('finding the exchange in client data', () => {
    test('the token item carrying its own conversions is read as a rate', () => {
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 2, creditCount: 3 }],
                },
            },
        };

        expect(exchangesFromClientData(game.clientData)).toEqual([
            {
                creditItemHrid: '/items/guild_credit_1',
                creditsPerToken: 1.5,
                tokensPerExchange: 2,
                creditsPerExchange: 3,
                via: 'conversion',
            },
        ]);
    });

    test('a shop line selling credits for tokens is read as a rate, bundle size and all', () => {
        game.clientData = {
            guildShopItemDetailMap: {
                a: {
                    itemHrid: '/items/guild_credit_1',
                    count: 10,
                    costs: [{ itemHrid: '/items/guild_token', count: 5 }],
                },
                // Not a credit, so not an exchange
                b: { itemHrid: '/items/coin', count: 1000, costs: [{ itemHrid: '/items/guild_token', count: 1 }] },
            },
        };

        expect(exchangesFromClientData(game.clientData)).toEqual([
            {
                creditItemHrid: '/items/guild_credit_1',
                creditsPerToken: 2,
                tokensPerExchange: 5,
                creditsPerExchange: 10,
                via: 'shop',
            },
        ]);
    });

    test('a credit item naming its own token price is read as a rate', () => {
        game.clientData = {
            itemDetailMap: {
                '/items/gold_guild_credit': { name: 'Gold Guild Credit', guildTokenCost: 60 },
            },
        };

        expect(exchangesFromClientData(game.clientData)).toEqual([
            {
                creditItemHrid: '/items/gold_guild_credit',
                creditsPerToken: 1 / 60,
                tokensPerExchange: 60,
                creditsPerExchange: 1,
                via: 'credit',
            },
        ]);
    });

    test('a guild-shaped map of exchange rules is read, one row per credit color', () => {
        game.clientData = {
            guildTokenExchangeDetailMap: {
                green: { creditItemHrid: '/items/green_guild_credit', guildTokenCount: 1, creditCount: 10 },
                gold: { creditItemHrid: '/items/gold_guild_credit', guildTokenCount: 60, creditCount: 1 },
                // Not an exchange: no credit named
                junk: { itemHrid: '/items/coin', count: 5 },
            },
        };

        expect(exchangesFromClientData(game.clientData).map((e) => [e.creditItemHrid, e.creditsPerToken])).toEqual([
            ['/items/green_guild_credit', 10],
            ['/items/gold_guild_credit', 1 / 60],
        ]);
    });

    test('a guild map of unrelated shapes is not mistaken for an exchange', () => {
        game.clientData = {
            guildBuffDetailMap: {
                '/guild_buffs/force': {
                    shrineHrid: '/guild_shrines/force',
                    levelCosts: [
                        { guildTokenCost: 400, creditCosts: [{ itemHrid: '/items/red_guild_credit', count: 2 }] },
                    ],
                },
            },
        };

        expect(exchangesFromClientData(game.clientData)).toEqual([]);
    });

    test('client data wins over the setting', () => {
        game.settings = { guildTokenCreditRate: 99 };
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 4 }],
                },
            },
        };

        const { exchanges, source } = readTokenCreditExchange();
        expect(source).toBe('client');
        expect(exchanges[0].creditsPerToken).toBe(4);
    });

    test('client data wins over a reading taken off the dialog', () => {
        game.captured = [{ creditItemHrid: '/items/green_guild_credit', creditsPerToken: 10 }];
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 4 }],
                },
            },
        };

        expect(readTokenCreditExchange().source).toBe('client');
    });

    test('a reading taken off the dialog wins over the setting, and is not an assumption', () => {
        game.settings = { guildTokenCreditRate: 1 };
        game.captured = [
            {
                creditItemHrid: '/items/green_guild_credit',
                creditsPerToken: 10,
                tokensPerExchange: 1,
                creditsPerExchange: 10,
            },
        ];

        const { exchanges, source } = readTokenCreditExchange();
        expect(source).toBe('captured');
        expect(exchanges).toEqual([
            {
                creditItemHrid: '/items/green_guild_credit',
                creditsPerToken: 10,
                tokensPerExchange: 1,
                creditsPerExchange: 10,
                via: 'captured',
            },
        ]);
    });

    test('a captured reading with no rate in it is ignored rather than believed', () => {
        game.settings = { guildTokenCreditRate: 3 };
        game.captured = [{ creditItemHrid: '/items/green_guild_credit', creditsPerToken: 0 }];

        expect(readTokenCreditExchange().source).toBe('setting');
    });

    test('with no client exchange, the setting stands in and says so', () => {
        game.settings = { guildTokenCreditRate: 3 };

        expect(readTokenCreditExchange()).toEqual({
            exchanges: [{ creditItemHrid: null, creditsPerToken: 3, via: 'setting' }],
            source: 'setting',
        });
    });

    test('the default rate is used when the player has set nothing', () => {
        expect(readTokenCreditExchange().exchanges[0].creditsPerToken).toBe(DEFAULT_TOKEN_CREDIT_RATE);
    });

    test('a rate of zero is the off switch, not a rate', () => {
        game.settings = { guildTokenCreditRate: 0 };

        expect(readTokenCreditExchange()).toEqual({ exchanges: [], source: 'unknown' });
    });

    test('the off switch keeps captured shop rates unpriced', () => {
        game.settings = { guildTokenCreditRate: 0 };
        game.captured = [
            {
                creditItemHrid: '/items/green_guild_credit',
                creditsPerToken: 10,
                tokensPerExchange: 1,
                creditsPerExchange: 10,
            },
        ];

        expect(readTokenCreditExchange()).toEqual({ exchanges: [], source: 'unknown' });
    });

    test('the off switch also suppresses all eight rates published by the actual token item', () => {
        game.settings = { guildTokenCreditRate: 0 };
        // The token's eight conversion rows from the captured test-client DTO.
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    hrid: '/items/guild_token',
                    name: 'Guild Token',
                    categoryHrid: '/item_categories/currency',
                    guildCreditConversions: [
                        { creditItemHrid: '/items/green_guild_credit', itemCount: 1, creditCount: 10 },
                        { creditItemHrid: '/items/brown_guild_credit', itemCount: 1, creditCount: 10 },
                        { creditItemHrid: '/items/white_guild_credit', itemCount: 1, creditCount: 10 },
                        { creditItemHrid: '/items/blue_guild_credit', itemCount: 1, creditCount: 10 },
                        { creditItemHrid: '/items/purple_guild_credit', itemCount: 1, creditCount: 1 },
                        { creditItemHrid: '/items/red_guild_credit', itemCount: 1, creditCount: 1 },
                        { creditItemHrid: '/items/silver_guild_credit', itemCount: 10, creditCount: 1 },
                        { creditItemHrid: '/items/gold_guild_credit', itemCount: 60, creditCount: 1 },
                    ],
                },
            },
        };

        expect(exchangesFromClientData(game.clientData)).toHaveLength(8);
        expect(readTokenCreditExchange()).toEqual({ exchanges: [], source: 'unknown' });
    });
});

describe('goldPerGuildToken', () => {
    test('chains the two conversions: credits per token × gold per credit', () => {
        game.clientData = {
            itemDetailMap: {
                ...creditsFromBronze(),
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
                },
            },
        };

        // A credit costs 10 × 100 = 1,000 gold; a token buys two of them
        expect(goldPerGuildToken('ask')).toBe(2000);
    });

    test('the pricing side reaches the credit half', () => {
        game.clientData = {
            itemDetailMap: {
                ...creditsFromBronze(),
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
                },
            },
        };

        expect(goldPerGuildToken('bid')).toBe(1800);
    });

    test('the setting rate is valued against the most valuable credit on offer', () => {
        game.settings = { guildTokenCreditRate: 2 };
        game.prices = { '/items/bronze_bar': { ask: 100 }, '/items/gold_bar': { ask: 500 } };
        game.clientData = {
            itemDetailMap: {
                ...creditsFromBronze(),
                '/items/gold_bar': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/guild_credit_2', itemCount: 10, creditCount: 1 },
                    ],
                },
            },
        };

        // credit_1 is worth 1,000 and credit_2 5,000 — a token buys two of the
        // better one
        expect(goldPerGuildToken('ask')).toBe(10_000);
    });

    test('the best exchange wins when the client publishes several', () => {
        game.clientData = {
            itemDetailMap: {
                ...creditsFromBronze(),
                '/items/guild_token': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 },
                        { creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 5 },
                    ],
                },
            },
        };

        expect(goldPerGuildToken('ask')).toBe(5000);
    });

    test('a generous rate on a cheap credit loses to a stingy one on an expensive credit', () => {
        game.prices = { '/items/bronze_bar': { ask: 100 }, '/items/gold_bar': { ask: 5000 } };
        game.clientData = {
            itemDetailMap: {
                ...twoCreditColors(),
                '/items/guild_token': {
                    guildCreditConversions: [
                        // 10 × 100 = 1,000 gold
                        { creditItemHrid: '/items/green_guild_credit', itemCount: 1, creditCount: 10 },
                        // 4 × 5,000 = 20,000 gold
                        { creditItemHrid: '/items/gold_guild_credit', itemCount: 1, creditCount: 4 },
                    ],
                },
            },
        };

        const valuation = explainGuildTokenValue('ask');
        expect(valuation.gold).toBe(20_000);
        expect(valuation.creditItemHrid).toBe('/items/gold_guild_credit');
        // The loser is still on the list, so the choice can be checked
        expect(tokenExchangeOptions('ask').options.map((o) => o.gold)).toEqual([20_000, 1000]);
    });

    test('a context prices the credit half on the player’s own side instead of the forced one', () => {
        game.prices = { '/items/bronze_bar': { ask: 100, bid: 60 }, '/items/gold_bar': { ask: 5000, bid: 3000 } };
        game.clientData = {
            itemDetailMap: {
                ...twoCreditColors(),
                '/items/guild_token': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/gold_guild_credit', itemCount: 1, creditCount: 4 },
                    ],
                },
            },
        };

        expect(explainGuildTokenValue('ask').gold).toBe(20_000);
        expect(explainGuildTokenValue('ask', { context: 'profit' }).gold).toBe(12_000);
    });

    test('gold per credit is taken per color, not from one color for all of them', () => {
        game.prices = { '/items/bronze_bar': { ask: 100 }, '/items/gold_bar': { ask: 5000 } };
        game.clientData = {
            itemDetailMap: {
                ...twoCreditColors(),
                '/items/guild_token': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/green_guild_credit', itemCount: 1, creditCount: 1 },
                        { creditItemHrid: '/items/gold_guild_credit', itemCount: 1, creditCount: 1 },
                    ],
                },
            },
        };

        const byCredit = Object.fromEntries(
            tokenExchangeOptions('ask').options.map((o) => [o.creditItemHrid, o.goldPerCredit])
        );
        expect(byCredit).toEqual({ '/items/green_guild_credit': 100, '/items/gold_guild_credit': 5000 });
    });

    test('a color with no priced conversion is kept on the list, unpriced, not silently dropped', () => {
        game.prices = { '/items/bronze_bar': { ask: 100 } };
        game.clientData = {
            itemDetailMap: {
                ...twoCreditColors(),
                '/items/guild_token': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/green_guild_credit', itemCount: 1, creditCount: 2 },
                        { creditItemHrid: '/items/gold_guild_credit', itemCount: 1, creditCount: 99 },
                    ],
                },
            },
        };

        const { options, best } = tokenExchangeOptions('ask');
        expect(options).toHaveLength(2);
        expect(best.creditItemHrid).toBe('/items/green_guild_credit');
        expect(options.find((o) => o.creditItemHrid === '/items/gold_guild_credit').gold).toBeNull();
    });

    test('a reading off the dialog prices the token the same way client data would', () => {
        game.settings = { guildTokenCreditRate: 1 };
        game.prices = { '/items/bronze_bar': { ask: 100 } };
        game.clientData = { itemDetailMap: twoCreditColors() };
        game.captured = [{ creditItemHrid: '/items/green_guild_credit', creditsPerToken: 10 }];

        const valuation = explainGuildTokenValue('ask');
        expect(valuation.gold).toBe(1000);
        expect(valuation).toMatchObject({ source: 'captured', assumed: false });
        expect(valuation.note).not.toContain('assumed');
    });

    test('a credit nothing converts into leaves the token unpriced rather than free', () => {
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_9', itemCount: 1, creditCount: 2 }],
                },
            },
        };

        expect(goldPerGuildToken('ask')).toBeNull();
    });

    test('no market prices at all leaves the token unpriced', () => {
        game.prices = {};
        game.clientData = { itemDetailMap: creditsFromBronze() };

        expect(goldPerGuildToken('ask')).toBeNull();
    });

    test('an unknown pricing mode falls back to the ask side rather than throwing', () => {
        game.clientData = { itemDetailMap: creditsFromBronze() };

        expect(goldPerGuildToken('nonsense')).toBe(1000);
    });
});

describe('how the valuation describes itself', () => {
    beforeEach(() => {
        game.clientData = { itemDetailMap: creditsFromBronze() };
    });

    test('a client rate is labelled via the exchange, without an assumption', () => {
        game.clientData.itemDetailMap['/items/guild_token'] = {
            guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
        };

        const valuation = explainGuildTokenValue('ask');
        expect(valuation).toMatchObject({ source: 'client', assumed: false, creditsPerToken: 2 });
        expect(valuation.note).toContain('via credit exchange');
        expect(valuation.note).not.toContain('assumed');
    });

    test('a setting rate says out loud that it is assumed', () => {
        const described = describeGuildTokenGold(1000, 'ask');

        expect(described.gold).toBe(1_000_000);
        expect(described.text).toContain('via credit exchange');
        expect(described.text).toContain('assumed rate');
        expect(described.title).toContain('guildTokenCreditRate');
    });

    test('nothing to price against describes nothing, so a caller can fall back to a count', () => {
        game.prices = {};

        expect(describeGuildTokenGold(1000, 'ask')).toBeNull();
    });

    test('zero tokens describe nothing', () => {
        expect(describeGuildTokenGold(0, 'ask')).toBeNull();
    });

    test('a prebuilt valuation is reused rather than rebuilt', () => {
        const valuation = explainGuildTokenValue('ask');
        const described = describeGuildTokenGold(2, 'ask', { valuation });

        expect(described.gold).toBe(2 * valuation.gold);
    });
});

describe('the dump command', () => {
    beforeEach(() => {
        game.prices = { '/items/bronze_bar': { ask: 100 }, '/items/gold_bar': { ask: 5000 } };
        game.clientData = {
            itemDetailMap: {
                ...twoCreditColors(),
                '/items/guild_token': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/green_guild_credit', itemCount: 1, creditCount: 10 },
                        { creditItemHrid: '/items/gold_guild_credit', itemCount: 60, creditCount: 1 },
                    ],
                },
            },
        };
    });

    test('every color is listed, named, with its two halves and their product', () => {
        const report = collectTokenExchangeDebug('ask');

        expect(report.source).toBe('client');
        expect(report.rows).toHaveLength(2);

        const green = report.rows.find((row) => row.creditItemHrid === '/items/green_guild_credit');
        expect(green).toMatchObject({
            name: 'Green Guild Credit',
            creditsPerToken: 10,
            tokensPerExchange: 1,
            creditsPerExchange: 10,
            goldPerCredit: 100,
            gold: 1000,
            picked: true,
        });

        const gold = report.rows.find((row) => row.creditItemHrid === '/items/gold_guild_credit');
        expect(gold).toMatchObject({ goldPerCredit: 5000, picked: false });
        // 60 tokens for one 5,000g credit is 83.3g a token — worse than green
        expect(gold.gold).toBeCloseTo(5000 / 60);
    });

    test('the printed report shows the pick, the rates and where they came from', () => {
        const text = formatTokenExchangeReport(collectTokenExchangeDebug('ask'));

        expect(text).toContain("the game's own client data");
        expect(text).toContain('ask side');
        expect(text).toContain('→ Green Guild Credit: 1 token → 10');
        expect(text).toContain('Gold Guild Credit: 60 tokens → 1');
        expect(text).toContain('Picked Green Guild Credit');
    });

    test('with nothing known it says so, and says what to do about it', () => {
        game.clientData = {};
        game.settings = { guildTokenCreditRate: 0 };

        const report = collectTokenExchangeDebug('ask');
        expect(report.rows).toEqual([]);
        expect(report.goldPerToken).toBeNull();

        const text = formatTokenExchangeReport(report);
        expect(text).toContain('No exchange rates are known');
        expect(text).toContain('guildTokenCreditRate');
    });

    test('a reading off the dialog is reported as one rather than as client data', () => {
        game.clientData = { itemDetailMap: twoCreditColors() };
        game.captured = [
            {
                creditItemHrid: '/items/green_guild_credit',
                creditsPerToken: 10,
                tokensPerExchange: 1,
                creditsPerExchange: 10,
                via: 'arrow',
            },
        ];

        const text = formatTokenExchangeReport(collectTokenExchangeDebug('ask'));
        expect(text).toContain('read off the screen');
        expect(text).toContain('[captured]');
    });

    test('the summary line names the gold, the color and how many exchanges were compared', () => {
        expect(tokenExchangeSummaryLine()).toBe('Guild token ≈ 1.0Kg via Green Guild Credit — 2 exchanges known');
    });

    test('the summary line owns up to an assumed rate', () => {
        game.clientData = { itemDetailMap: twoCreditColors() };
        game.settings = { guildTokenCreditRate: 2 };

        expect(tokenExchangeSummaryLine()).toContain('(assumed rate)');
    });

    test('the summary line says unpriced rather than zero when nothing is known', () => {
        game.clientData = {};
        game.settings = { guildTokenCreditRate: 0 };

        expect(tokenExchangeSummaryLine()).toContain('unpriced');
    });
});

describe('the per-color table fallback (defaultRates)', () => {
    /** The items for each color: a cheap conversion at its own price, so every color is priceable */
    function colorItems(prices) {
        const items = {};
        for (const [color, price] of Object.entries(prices)) {
            items[`/items/${color}_bar`] = {
                name: `${color} bar`,
                guildCreditConversions: [
                    { creditItemHrid: `/items/${color}_guild_credit`, itemCount: 1, creditCount: 1 },
                ],
            };
            items[`/items/${color}_guild_credit`] = { name: `${color} credit` };
            game.prices[`/items/${color}_bar`] = { ask: price, bid: price };
        }
        return items;
    }
    // The live test-server prices: 1 token is 1 purple, 10 blue, 1/60 gold, 10 white, 10 brown, 1/10 silver
    const LIVE = { purple: 10_680, blue: 800, gold: 494_000, white: 500, brown: 400, silver: 55_125, red: 900 };

    test('with no client rate and no capture the table prices the token off the best color, not assumed', () => {
        game.clientData = { itemDetailMap: colorItems(LIVE) };

        const valuation = explainGuildTokenValue('ask', { defaultRates: true });

        expect(valuation.source).toBe('default');
        expect(valuation.assumed).toBe(false);
        // purple 1 x 10,680 beats gold 494,000/60 = 8,233 and silver 5,512
        expect(valuation.creditItemHrid).toBe('/items/purple_guild_credit');
        expect(valuation.gold).toBeCloseTo(10_680, 6);
    });

    test("without the option the same data is still the setting's assumed guess (net worth, loot log)", () => {
        game.clientData = { itemDetailMap: colorItems(LIVE) };

        const valuation = explainGuildTokenValue('ask');

        expect(valuation.source).toBe('setting');
        expect(valuation.assumed).toBe(true);
    });

    test('a client rate wins over the table', () => {
        game.clientData = {
            itemDetailMap: {
                ...colorItems(LIVE),
                '/items/guild_token': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/blue_guild_credit', itemCount: 1, creditCount: 10 },
                    ],
                },
            },
        };

        const valuation = explainGuildTokenValue('ask', { defaultRates: true });

        expect(valuation.source).toBe('client');
        expect(valuation.creditItemHrid).toBe('/items/blue_guild_credit');
    });

    test('one captured color shadows only its own color, the table fills the rest', () => {
        game.clientData = { itemDetailMap: colorItems(LIVE) };
        game.captured = [
            {
                creditItemHrid: '/items/blue_guild_credit',
                creditsPerToken: 5,
                tokensPerExchange: 1,
                creditsPerExchange: 5,
            },
        ];

        const { options, source } = tokenExchangeOptions('ask', { defaultRates: true });

        expect(source).toBe('captured');
        const byHrid = Object.fromEntries(options.map((option) => [option.creditItemHrid, option]));
        expect(byHrid['/items/blue_guild_credit'].creditsPerToken).toBe(5);
        expect(byHrid['/items/blue_guild_credit'].via).toBe('captured');
        expect(byHrid['/items/gold_guild_credit'].via).toBe('default');
        // Not the one capture alone: purple is still the best
        expect(explainGuildTokenValue('ask', { defaultRates: true }).creditItemHrid).toBe('/items/purple_guild_credit');
    });

    test('a color with no priced conversion stays unpriced rather than dropping the others', () => {
        game.clientData = { itemDetailMap: colorItems({ ...LIVE, purple: 0 }) };

        const { options, best } = tokenExchangeOptions('ask', { defaultRates: true });

        expect(options.find((option) => option.creditItemHrid === '/items/purple_guild_credit').gold).toBeNull();
        expect(best.creditItemHrid).toBe('/items/gold_guild_credit');
    });

    test('with no color in the client data there is no table to read, so only the setting is left', () => {
        // creditsFromBronze names /items/guild_credit_1, which is no color in the table
        game.clientData = { itemDetailMap: creditsFromBronze() };

        const valuation = explainGuildTokenValue('ask', { defaultRates: true });

        expect(valuation.source).toBe('setting');
        expect(valuation.assumed).toBe(true);
    });

    test('the explicit zero still switches everything off, table included', () => {
        game.clientData = { itemDetailMap: colorItems(LIVE) };
        game.settings.guildTokenCreditRate = 0;

        const valuation = explainGuildTokenValue('ask', { defaultRates: true });

        expect(valuation.source).toBe('unknown');
        expect(valuation.gold).toBeNull();
    });
});

describe('loading the stored readings', () => {
    test('asks the capture module to hydrate', async () => {
        await hydrateTokenExchangeCaptures();

        expect(game.hydrated).toBe(1);
    });

    test('a storage failure is logged, never thrown into the analysis', async () => {
        game.hydrateFails = true;
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(hydrateTokenExchangeCaptures()).resolves.toBeUndefined();

        expect(error).toHaveBeenCalled();
        error.mockRestore();
    });
});
