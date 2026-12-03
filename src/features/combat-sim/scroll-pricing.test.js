import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ shop: {}, prices: {}, settings: {}, mode: 'standard' }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterGameMode: () => game.mode,
        getInitClientData: () => ({
            labyrinthShopItemDetailMap: game.shop,
            itemDetailMap: {
                '/items/pathseeker_lodestone': { name: 'Pathseeker Lodestone' },
                '/items/labyrinth_essence': { name: 'Labyrinth Essence' },
            },
        }),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSettingValue: (key, fallback) => game.settings[key] ?? fallback },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, { mode = 'ask' } = {}) => game.prices[hrid]?.[mode] ?? null,
    getItemPriceInfo: (hrid, { mode = 'ask' } = {}) => ({
        price: game.prices[hrid]?.[mode] ?? null,
        source: 'book',
        estimated: false,
    }),
    getItemPrices: (hrid) => game.prices[hrid] ?? null,
}));

const { scrollTokenRate, priceScrollRow, scrollGoldPerStep } = await import('./scroll-pricing.js');
const { priceScrollByTokens } = await import('../../utils/token-worth.js');

/** A scroll result row as the advisor produces it. */
function scrollRow(profitGainPerHour, { measuresLoss = false } = {}) {
    return {
        candidate: { type: 'scroll', measuresLoss, description: 'Add Scroll of Combat Drop (+15%)' },
        economics: { profitGainPerHour },
    };
}

beforeEach(() => {
    game.settings = {};
    game.mode = 'standard';
    // Real shop shape: Pathseeker Lodestone costs 1,000 tokens and sells for 6.8M, so 6.8K/token
    game.shop = {
        lodestone: {
            itemHrid: '/items/pathseeker_lodestone',
            cost: { itemHrid: '/items/labyrinth_token', count: 1000 },
        },
        essence: {
            itemHrid: '/items/labyrinth_essence',
            cost: { itemHrid: '/items/labyrinth_token', count: 1 },
            outputCount: 10,
        },
    };
    game.prices = { '/items/pathseeker_lodestone': { ask: 6_800_000 }, '/items/labyrinth_essence': { ask: 100 } };
});

describe('scrollTokenRate', () => {
    test('is the best gold/token from the Labyrinth Shop, with the item behind it', () => {
        const rate = scrollTokenRate();
        // 6,800 gross, 4% sale tax off, as the sim's own Profit/hr is net of it
        expect(rate.value).toBeCloseTo(6528, 6);
        expect(rate.itemHrid).toBe('/items/pathseeker_lodestone');
        expect(rate.itemName).toBe('Pathseeker Lodestone');
    });

    test('an Iron Cow character pays no sale tax, so the token keeps its gross value', () => {
        game.mode = 'ironcow';
        expect(scrollTokenRate().value).toBeCloseTo(6800, 6);
        const priced = priceScrollRow(scrollRow(1_200_000), scrollTokenRate());
        expect(priced.costPerScroll).toBeCloseTo(204_000, 3);
        expect(priced.basis).toContain('= 204.0K per scroll');
    });

    test('is null when nothing in the shop is priced', () => {
        game.prices = {};
        expect(scrollTokenRate()).toBeNull();
    });
});

describe('priceScrollRow', () => {
    test('prices a scroll at 30 tokens x the best gold/token, per scroll and per hour', () => {
        const priced = priceScrollRow(scrollRow(1_200_000), scrollTokenRate());
        expect(priced.basis).toBe('30 tokens × 6.5K/token (Pathseeker Lodestone, after tax) = 195.8K per scroll');
        expect(priced.costPerScroll).toBeCloseTo(195_840, 3);
        // A 30-minute buff kept up all hour is bought twice
        expect(priced.costPerHour).toBeCloseTo(391_680, 3);
        expect(priced.gainPerScroll).toBe(600_000);
        expect(priced.netPerHour).toBeCloseTo(808_320, 3);
        expect(priced.worthIt).toBe(true);
    });

    test('a scroll whose gain is below its token cost is a net loss', () => {
        // 300K/hr is 150K per scroll against 195.8K of tokens (after the 4% sale tax)
        const priced = priceScrollRow(scrollRow(300_000), scrollTokenRate());
        expect(priced.netPerHour).toBeCloseTo(-91_680, 3);
        expect(priced.worthIt).toBe(false);
        expect(priced.verdict).toBe('Net loss −91.7K/hr: the same tokens buy more as Pathseeker Lodestone');
        expect(priced.netText).toBe('−45.8K per scroll');
    });

    test('a scroll that exactly pays for its tokens is break-even, not a "−0 loss"', () => {
        // 1,000/token x 30 tokens x 2 scrolls an hour = 60,000/hr of tokens
        const rate = { value: 1000, itemHrid: '/items/pathseeker_lodestone', itemName: 'Pathseeker Lodestone' };
        const priced = priceScrollRow(scrollRow(60_000), rate);
        expect(priced.netPerHour).toBe(0);
        expect(priced.breakEven).toBe(true);
        expect(priced.netHourText).toBe('0');
        expect(priced.verdict).toBe('Break-even: the scroll adds exactly what the tokens are worth');
        expect(priced.verdict).not.toContain('loss');
    });

    test('the Net / hr cell text keeps its sign and loss word away from break-even', () => {
        expect(priceScrollRow(scrollRow(1_200_000), scrollTokenRate()).netHourText).toBe('+808.3K');
        expect(priceScrollRow(scrollRow(300_000), scrollTokenRate()).netHourText).toBe('−91.7K loss');
    });

    test('a scroll already carried is read as what dropping it loses', () => {
        // Turning it off drops Profit/hr by 1.2M, so carrying it adds 1.2M
        const priced = priceScrollRow(scrollRow(-1_200_000, { measuresLoss: true }), scrollTokenRate());
        expect(priced.gainPerHour).toBe(1_200_000);
        expect(priced.worthIt).toBe(true);
    });

    test('falls back to the baseline when the row has no economics', () => {
        const row = { candidate: { type: 'scroll' }, metrics: { profitPerHour: 1_500_000 } };
        const priced = priceScrollRow(row, scrollTokenRate(), { profitPerHour: 300_000 });
        expect(priced.gainPerHour).toBe(1_200_000);
    });

    test('is null without a token value', () => {
        expect(priceScrollRow(scrollRow(1_000_000), null)).toBeNull();
    });
});

describe('priceScrollByTokens', () => {
    test('a free gain of exactly the cost is not worth it', () => {
        expect(priceScrollByTokens({ tokenValue: 100, profitGainPerHour: 6000 }).worthIt).toBe(false);
    });
});

describe('scrollTokenRate pricing side', () => {
    test('follows profitCalc_pricingMode and ignores the dungeon-only respect toggle', async () => {
        game.prices = {
            '/items/pathseeker_lodestone': { ask: 6_800_000, bid: 5_000_000 },
        };
        game.settings = { expectedValue_respectPricingMode: false };
        // Hybrid is the default mode: the ask, whatever the dungeon-token toggle says
        expect(scrollTokenRate().value).toBeCloseTo(6528, 6);
    });
});

describe('scrollTokenRate under a bid-side mode', () => {
    test('conservative mode prices the bid, with the respect toggle off or on', () => {
        game.prices = { '/items/pathseeker_lodestone': { ask: 6_800_000, bid: 5_000_000 } };
        game.settings = { profitCalc_pricingMode: 'conservative', expectedValue_respectPricingMode: false };
        expect(scrollTokenRate().value).toBeCloseTo(4800, 6);
        game.settings = { profitCalc_pricingMode: 'conservative' };
        expect(scrollTokenRate().value).toBeCloseTo(4800, 6);
    });
});

describe('scrollGoldPerStep', () => {
    test('is the token cost per hour over the number of 0.01% steps the scroll adds', () => {
        // 408K/hr of tokens for +4% = 400 steps of 0.01%
        expect(scrollGoldPerStep(408_000, 4)).toBeCloseTo(1020, 6);
    });

    test('has no figure for no gain, a loss, or a delta inside the noise', () => {
        expect(scrollGoldPerStep(408_000, 0)).toBe(Infinity);
        expect(scrollGoldPerStep(408_000, -2)).toBe(Infinity);
        expect(scrollGoldPerStep(408_000, 4, false)).toBe(Infinity);
        expect(scrollGoldPerStep(408_000, Number.NaN)).toBe(Infinity);
    });
});

describe('priceScrollRow reads the seal shop cost', () => {
    test('a seal repriced in the Labyrinth Shop is costed at its new token count, as net worth values it', () => {
        game.shop.seal = {
            itemHrid: '/items/seal_of_combat_drop',
            cost: { itemHrid: '/items/labyrinth_token', count: 45 },
        };
        const row = scrollRow(1_200_000);
        row.candidate.buffTypeHrid = '/buff_types/combat_drop_quantity';
        const rate = scrollTokenRate();
        const priced = priceScrollRow(row, rate);
        expect(priced.costPerScroll).toBeCloseTo(45 * rate.value, 6);
        expect(priced.basis).toMatch(/^45 tokens/);
    });

    test('a seal with no shop line, or a row without a buff type, falls back to 30 tokens', () => {
        const rate = scrollTokenRate();
        const row = scrollRow(1_200_000);
        row.candidate.buffTypeHrid = '/buff_types/combat_drop_quantity';
        expect(priceScrollRow(row, rate).costPerScroll).toBeCloseTo(30 * rate.value, 6);
        expect(priceScrollRow(scrollRow(1_200_000), rate).basis).toMatch(/^30 tokens/);
    });
});
