import { describe, test, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    dungeon: vi.fn(),
    dungeonDetail: vi.fn(),
    labyrinth: vi.fn(),
    task: vi.fn(),
    getItemPrice: vi.fn(),
    getItemPriceInfo: vi.fn(),
    guild: vi.fn(),
    ev: { isInitialized: true, initialize: vi.fn() },
}));

vi.mock('../market/expected-value-calculator.js', () => ({
    default: mocks.ev,
}));
vi.mock('../../utils/token-valuation.js', () => ({
    SEAL_HRIDS: new Set(),
    calculateLabyrinthItemValue: () => null,
    DUNGEON_TOKEN_HRIDS: new Set([
        '/items/chimerical_token',
        '/items/sinister_token',
        '/items/enchanted_token',
        '/items/pirate_token',
    ]),
    calculateDungeonTokenValue: mocks.dungeon,
    calculateDungeonTokenValueDetail: mocks.dungeonDetail,
    calculateLabyrinthTokenValueDetail: mocks.labyrinth,
}));
vi.mock('../tasks/task-profit-calculator.js', () => ({
    calculateTaskTokenValue: mocks.task,
    // Mirrors the real valueTaskRewards (covered in task-profit-calculator.test.js)
    valueTaskRewards: (data, { tokens = 0 } = {}) =>
        !data || data.error || !Number.isFinite(data.tokenValue)
            ? null
            : tokens * data.tokenValue + tokens * (Number.isFinite(data.giftPerTaskPoint) ? data.giftPerTaskPoint : 0),
}));
vi.mock('../guild/guild-token-value.js', () => ({
    explainGuildTokenValue: mocks.guild,
    isGuildTokenHrid: (hrid) => /(?:^|\/)guild_token$/.test(String(hrid || '')),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: mocks.getItemPrice,
    getItemPriceInfo: mocks.getItemPriceInfo,
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    // Floored per listed unit, as the real one is; a token's share of a listing is not
    calculatePriceAfterTax: (price, rate = 0.04) => Math.floor(price * (1 - rate) + 1e-9),
    calculateValueAfterTax: (value, rate = 0.04) => value * (1 - rate),
}));

import { resolveCurrencyValue, isNonMarketCurrency, isCurrencyValueGuessed } from './loot-log-currency.js';

describe('resolveCurrencyValue', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.ev.isInitialized = true;
    });

    test('a cowbell is a tenth of the bag after the bag 18% tax, whatever the EV toggle says', () => {
        mocks.getItemPrice.mockReturnValue(1_000_000);
        expect(resolveCurrencyValue('/items/cowbell', 'ask')).toBeCloseTo(82_000, 6);
        expect(mocks.getItemPrice).toHaveBeenCalledWith('/items/bag_of_10_cowbells', { mode: 'ask' });
    });

    test('the ask and bid columns quote their own side of the book, whatever the pricing mode', () => {
        // Each side is read as an exact book side; the book is richer at the ask
        mocks.getItemPrice.mockImplementation((hrid, { mode }) => (mode === 'ask' ? 1_000_000 : 800_000));
        expect(resolveCurrencyValue('/items/cowbell', 'ask')).toBeCloseTo(82_000, 6);
        expect(resolveCurrencyValue('/items/cowbell', 'bid')).toBeCloseTo(65_600, 6);

        mocks.dungeon.mockImplementation((hrid, a, b, side) => (side === 'ask' ? 1_500 : 1_200));
        expect(resolveCurrencyValue('/items/chimerical_token', 'ask')).toBeCloseTo(1_440, 6);
        expect(resolveCurrencyValue('/items/chimerical_token', 'bid')).toBeCloseTo(1_152, 6);

        mocks.labyrinth.mockImplementation((a, b, side) => ({ value: side === 'ask' ? 2_000 : 1_000, itemHrid: 'x' }));
        expect(resolveCurrencyValue('/items/labyrinth_token', 'ask')).toBeCloseTo(1_920, 6);
        expect(resolveCurrencyValue('/items/labyrinth_token', 'bid')).toBeCloseTo(960, 6);
    });

    test('a task token has one valuation, so both sides share it, and it includes the Task Point gift share', () => {
        mocks.task.mockReturnValue({ tokenValue: 30_000, giftPerTaskPoint: 1_500 });
        expect(resolveCurrencyValue('/items/task_token', 'ask')).toBe(31_500);
        expect(resolveCurrencyValue('/items/task_token', 'bid')).toBe(31_500);
    });

    test('a dungeon token is its best shop line after market tax, since turning it into coins is a sale', () => {
        mocks.dungeon.mockReturnValue(1_500);
        expect(resolveCurrencyValue('/items/sinister_token', 'ask')).toBeCloseTo(1_440, 6);
        expect(mocks.dungeon).toHaveBeenCalledWith('/items/sinister_token', undefined, undefined, 'ask');
    });

    test('a labyrinth token is its best shop reward after market tax', () => {
        mocks.labyrinth.mockReturnValue({ value: 2_000, itemHrid: '/items/x' });
        expect(resolveCurrencyValue('/items/labyrinth_token')).toBeCloseTo(1_920, 6);
    });

    test('a token worth a fraction of a listing keeps its fraction: only a listed unit is floored', () => {
        mocks.dungeon.mockReturnValue(1_500.75);
        expect(resolveCurrencyValue('/items/pirate_token')).toBeCloseTo(1_440.72, 6);
        mocks.labyrinth.mockReturnValue({ value: 2_000.5, itemHrid: '/items/x' });
        expect(resolveCurrencyValue('/items/labyrinth_token')).toBeCloseTo(1_920.48, 6);
    });

    test('task tokens use the task shop valuation, starting the EV calculator if nothing else did', () => {
        mocks.ev.isInitialized = false;
        mocks.task.mockReturnValue({ tokenValue: 30_000 });
        expect(resolveCurrencyValue('/items/task_token')).toBe(30_000);
        expect(mocks.ev.initialize).toHaveBeenCalledTimes(1);
    });

    test('every task-token valuation before the calculator is ready asks it to start; it joins them into one pass', () => {
        mocks.ev.isInitialized = false;
        mocks.ev.initialize.mockClear();
        mocks.task.mockReturnValue({ tokenValue: 30_000 });
        for (let i = 0; i < 5; i++) resolveCurrencyValue('/items/task_token');
        expect(mocks.ev.initialize).toHaveBeenCalledTimes(5);

        mocks.ev.isInitialized = true;
        resolveCurrencyValue('/items/task_token');
        expect(mocks.ev.initialize).toHaveBeenCalledTimes(5);
    });

    test('an unpriceable currency is null so the caller falls back, and an ordinary item is not a currency', () => {
        mocks.task.mockReturnValue({ tokenValue: null });
        mocks.getItemPrice.mockReturnValue(null);
        expect(resolveCurrencyValue('/items/task_token')).toBeNull();
        expect(resolveCurrencyValue('/items/cowbell')).toBeNull();
        expect(resolveCurrencyValue('/items/milk')).toBeNull();
        expect(isNonMarketCurrency('/items/milk')).toBe(false);
    });
});

describe('resolveCurrencyValue for guild tokens', () => {
    test('values a guild token at its best credit exchange, per side', () => {
        mocks.guild.mockImplementation((side) => ({ gold: side === 'bid' ? 800 : 1_000, assumed: false }));
        expect(isNonMarketCurrency('/items/guild_token')).toBe(true);
        expect(resolveCurrencyValue('/items/guild_token', 'ask')).toBe(1_000);
        expect(resolveCurrencyValue('/items/guild_token', 'bid')).toBe(800);
    });

    test('an assumed rate or no rate is unpriced (null), never 0', () => {
        mocks.guild.mockReturnValue({ gold: 1_000, assumed: true });
        expect(resolveCurrencyValue('/items/guild_token', 'ask')).toBeNull();
        mocks.guild.mockReturnValue({ gold: null, assumed: false });
        expect(resolveCurrencyValue('/items/guild_token', 'ask')).toBeNull();
    });
});

describe('isCurrencyValueGuessed', () => {
    beforeEach(() => vi.clearAllMocks());

    test('a dungeon token whose best shop item is priced from the value map is a guess, on the side asked', () => {
        mocks.dungeonDetail.mockImplementation((hrid, a, b, side) => ({ value: 10, estimated: side === 'bid' }));
        expect(isCurrencyValueGuessed('/items/chimerical_token', 'bid')).toBe(true);
        expect(isCurrencyValueGuessed('/items/chimerical_token', 'ask')).toBe(false);
        expect(mocks.dungeonDetail).toHaveBeenCalledWith('/items/chimerical_token', undefined, undefined, 'bid');
    });

    test('a token with no valuation, and every other currency, is never a guess', () => {
        mocks.dungeonDetail.mockReturnValue(null);
        expect(isCurrencyValueGuessed('/items/chimerical_token')).toBe(false);
        mocks.getItemPriceInfo.mockReturnValue({ price: 1_000_000, source: 'book', estimated: false });
        expect(isCurrencyValueGuessed('/items/cowbell')).toBe(false);
        expect(isCurrencyValueGuessed('/items/task_token')).toBe(false);
        expect(mocks.dungeonDetail).toHaveBeenCalledTimes(1);
    });

    test('a task token is a guess when its best chest or its gift share holds a value-map price', () => {
        mocks.task.mockReturnValue({ tokenValue: 100, isEstimated: true });
        expect(isCurrencyValueGuessed('/items/task_token')).toBe(true);
        mocks.task.mockReturnValue({ tokenValue: 100, isEstimated: false, giftIsEstimated: true });
        expect(isCurrencyValueGuessed('/items/task_token')).toBe(true);
        mocks.task.mockReturnValue({ tokenValue: 100, isEstimated: false, giftIsEstimated: false });
        expect(isCurrencyValueGuessed('/items/task_token')).toBe(false);
    });

    test('a loose cowbell is a guess when the bag it is a tenth of is priced from the value map', () => {
        mocks.getItemPriceInfo.mockImplementation((hrid, { mode }) => ({
            price: 1_000_000,
            source: mode === 'bid' ? 'value' : 'book',
            estimated: mode === 'bid',
        }));
        expect(isCurrencyValueGuessed('/items/cowbell', 'bid')).toBe(true);
        expect(isCurrencyValueGuessed('/items/cowbell', 'ask')).toBe(false);
        expect(mocks.getItemPriceInfo).toHaveBeenCalledWith('/items/bag_of_10_cowbells', { mode: 'bid' });
    });
});
