import { beforeEach, describe, expect, test, vi } from 'vitest';
import { extendSession, foldSessions, createSession, finalizeSession, recordSuccess } from './enhancement-session.js';

const game = vi.hoisted(() => ({ settings: {}, quote: null, age: 0, live: false }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key],
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => game.quote !== undefined,
        getPrice: () => game.quote,
        getPriceTimestamp: () => (game.age === null ? null : Date.now() - game.age),
        get liveSourced() {
            return game.live;
        },
    },
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ getIronCowValue: () => game.ironCow ?? null }));

const { default: dataManager } = await import('../../core/data-manager.js');
const { _resetMarketValues, adoptStoredRangeState } = await import('../../utils/market-values.js');
const { getItemPriceInfo } = await import('../../utils/market-data.js');
const { readMarketPair, salePriceFrom, savedSalePrices } = await import('./enhancement-sale-prices.js');

const SWORD = '/items/sword';
const price = (level, at) => ({ level, at, ask: 100 * level + 10, bid: 100 * level });

let clock = 0;
/** A finished run with a saved price at both ends */
function run(from, to) {
    const session = createSession(SWORD, 'Sword', from, to);
    const start = (clock += 1_000_000);
    Object.assign(session, { id: `session_${start}`, startTime: start });
    for (let level = from; level < to; level++) recordSuccess(session, level, level + 1);
    const end = start + 10_000;
    Object.assign(session, { lastUpdateTime: end, lastAttempt: { timestamp: end, level: to } });
    finalizeSession(session, end);
    session.salePrices = { start: price(from, start), end: price(to, end) };
    return session;
}

beforeEach(() => {
    game.settings = {};
    game.quote = null;
    game.ironCow = null;
    game.age = 0;
    game.live = false;
    vi.restoreAllMocks();
    _resetMarketValues();
});

describe('the market pair', () => {
    test.each([
        ['both sides', { ask: 120, bid: 100 }, { ask: 120, bid: 100 }],
        ['a side nobody stands on', { ask: 120, bid: null }, { ask: 120, bid: null }],
        ['sides sent as 0 and -1', { ask: -1, bid: 0 }, { ask: null, bid: null }],
        ['nobody at all', null, { ask: null, bid: null }],
    ])('%s', (_name, quote, expected) => {
        game.quote = quote;
        const pair = readMarketPair(SWORD, 3);
        expect(pair).toMatchObject({ level: 3, ...expected });
    });

    test('a side held at the usual price, with the ranges off, is no price', () => {
        adoptStoredRangeState(true, Date.now());
        game.quote = { ask: 120, bid: 100, askEstimated: true };
        expect(readMarketPair(SWORD, 3)).toMatchObject({ ask: null, bid: 100 });
    });

    test('live prices on the test server are not pulled into that server\u2019s range', () => {
        const values = { marketValuesVersion: 1, marketItemValues: { [SWORD]: { 3: 1000 } } };
        vi.spyOn(dataManager, 'getMarketItemValues').mockReturnValue(values);
        game.quote = { ask: 90_000, bid: 80_000 };
        expect(readMarketPair(SWORD, 3).ask).toBeLessThan(90_000);
        game.live = true;
        expect(readMarketPair(SWORD, 3)).toMatchObject(game.quote);
    });

    test.each([
        ['the newest market file, about to be replaced', 75, true],
        ['an expired copy', 3 * 24 * 60, false],
        ['just past the limit', 121, false],
        ['stamped ahead of the clock', -121, false],
        ['of no known time', null, false],
    ])('is read by its age: %s', (_name, minutes, read) => {
        game.quote = { ask: 120, bid: 100 };
        game.age = minutes === null ? null : minutes * 60_000;
        expect(readMarketPair(SWORD, 3) !== null).toBe(read);
    });

    test('is not read while the market is not loaded', () => {
        game.quote = undefined;
        expect(readMarketPair(SWORD, 3)).toBeNull();
    });

    test.each([
        ['conservative', false],
        ['hybrid', false],
        ['hybrid', true],
        ['optimistic', true],
        ['patientBuy', true],
    ])('sells at what getItemPriceInfo reads of the same market: %s, tick %s', (mode, tick) => {
        game.settings = { profitCalc_pricingMode: mode, profitCalc_patientTickSell: tick };
        for (const quote of [
            { ask: 12_000, bid: 10_000 },
            { ask: 101, bid: 100 },
            { ask: 500, bid: 500 },
            { ask: 500, bid: null },
            { ask: null, bid: 500 },
        ]) {
            game.quote = quote;
            const now = getItemPriceInfo(SWORD, { enhancementLevel: 3, context: 'profit', side: 'sell' }).price;
            expect(salePriceFrom(SWORD, readMarketPair(SWORD, 3))).toBe(now);
        }
    });

    test('an Iron Cow value stands before the saved pair, as it does before the market', () => {
        game.ironCow = { price: 7, source: 'vendor' };
        expect(salePriceFrom(SWORD, price(0, 1))).toBe(7);
    });
});

describe('the prices a session was recorded with', () => {
    const merged = (...runs) => foldSessions(runs);
    const without = (key, session) => {
        session.salePrices[key] = null;
        return session;
    };
    test.each([
        ['one run', () => run(2, 5), [2, 5]],
        [
            'merged runs: the first one\u2019s start, the last one\u2019s end',
            () => merged(run(1, 3), run(3, 5), run(5, 6)),
            [1, 6],
        ],
        ['merged twice over', () => merged(merged(run(1, 3), run(3, 5)), run(5, 6)), [1, 6]],
        [
            'a middle run without any',
            () => merged(run(1, 3), Object.assign(run(3, 5), { salePrices: null }), run(5, 6)),
            [1, 6],
        ],
        ['the first run without a start', () => merged(without('start', run(1, 3)), run(3, 5)), null],
        ['the last run without an end', () => merged(run(1, 3), without('end', run(3, 5))), null],
        ['a run recorded before', () => Object.assign(run(1, 3), { salePrices: undefined }), null],
        [
            'merged by a build that kept no record of the first, back at the same level',
            () => {
                const session = merged(run(3, 4), Object.assign(run(4, 5), { startLevel: 4 }));
                delete session.mergedParts;
                session.salePrices.start.level = session.startLevel;
                return session;
            },
            null,
        ],
        [
            'extended, its next attempts on a build that knows nothing of the field',
            () => {
                const session = run(1, 3);
                extendSession(session, 5, session.endTime);
                recordSuccess(session, 3, 4);
                return session;
            },
            null,
        ],
        [
            'the same, back at the level it had then',
            () => {
                const session = run(1, 3);
                session.lastAttempt = { timestamp: session.endTime + 3_600_000 };
                return session;
            },
            null,
        ],
    ])('%s', (_name, make, levels) => {
        const session = make();
        const before = JSON.stringify(session);
        const saved = savedSalePrices(session);
        expect(saved && [saved.start.level, saved.end.level]).toEqual(levels);
        expect(JSON.stringify(session)).toBe(before);
    });
});
