/**
 * Whether an alchemy action beats selling, read from the tooltip's own "Instead of selling" routes.
 * Hard fixtures: each action winning alone, three winners in an order that is not the per-hour order, a partial
 * winner ahead of a whole one, a route with no gold rate charged, a tie, and a loss.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const world = vi.hoisted(() => ({ routes: [], ironCow: false }));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => world.ironCow,
}));
vi.mock('./alchemy-instead-of-buying.js', () => ({
    sourceSupply: () => null,
    bookPrice: () => null,
    liveSellRoutes: () => ({ sellValue: 100, routes: world.routes }),
}));

const { alchemyBeatsSelling, alchemyBeatsSellingText, heldCopiesGainText } =
    await import('./transmute-beats-selling.js');

/** The shape `findAlchemySellRoutes` returns */
const route = (over = {}) => ({
    actionType: 'transmute',
    margin: 50,
    secondsPerUnit: 18,
    timeCostPerUnit: 10,
    partlyUnpriced: false,
    unpriced: [],
    ...over,
});

beforeEach(() => {
    world.routes = [];
    world.ironCow = false;
});

describe('alchemyBeatsSelling', () => {
    test('a winning transmute route gives its gain per hour over the gold rate', () => {
        world.routes = [route()];
        expect(alchemyBeatsSelling('/items/x')).toEqual({
            gainPerHour: 10_000,
            gainPerUnit: 50,
            actionType: 'transmute',
        });
    });

    test('a coinify that wins alone is a win too', () => {
        world.routes = [route({ actionType: 'coinify' })];
        expect(alchemyBeatsSelling('/items/x')).toEqual({
            gainPerHour: 10_000,
            gainPerUnit: 50,
            actionType: 'coinify',
        });
    });

    test('a decompose that wins alone is a win too', () => {
        world.routes = [route({ actionType: 'decompose', margin: 5, secondsPerUnit: 3.6 })];
        expect(alchemyBeatsSelling('/items/x')).toEqual({
            gainPerHour: 5_000,
            gainPerUnit: 5,
            actionType: 'decompose',
        });
    });

    test('of several winners the best per hour is kept, whatever the list order', () => {
        // Coinify has the larger margin per unit, but transmute is faster and wins per hour
        world.routes = [
            route({ actionType: 'coinify', margin: 90, secondsPerUnit: 60 }),
            route({ actionType: 'transmute', margin: 50, secondsPerUnit: 18 }),
            route({ actionType: 'decompose', margin: 20, secondsPerUnit: 18 }),
        ];
        expect(alchemyBeatsSelling('/items/x')).toEqual({
            gainPerHour: 10_000,
            gainPerUnit: 50,
            actionType: 'transmute',
        });
    });

    test('a partial winner is skipped and a whole one behind it kept', () => {
        world.routes = [
            route({ actionType: 'decompose', margin: 900, partlyUnpriced: true }),
            route({ actionType: 'coinify' }),
        ];
        expect(alchemyBeatsSelling('/items/x')).toEqual({
            gainPerHour: 10_000,
            gainPerUnit: 50,
            actionType: 'coinify',
        });
    });

    test('an Iron Cow character, which cannot sell on the market, gets nothing', () => {
        world.routes = [route()];
        world.ironCow = true;
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
    });

    test('no route at all: selling wins', () => {
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
    });

    test('no gold rate set: nothing charged, so no claim over a rate', () => {
        world.routes = [route({ timeCostPerUnit: 0 })];
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
    });

    test('a partial figure (an output unpriced) is not a claim', () => {
        world.routes = [route({ partlyUnpriced: true })];
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
        world.routes = [route({ unpriced: ['/items/gem'] })];
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
    });

    test('a tie or a loss gives nothing', () => {
        world.routes = [route({ margin: 0 })];
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
        world.routes = [route({ margin: -5 })];
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
    });

    test('a route with no duration is not worked out', () => {
        world.routes = [route({ secondsPerUnit: 0 })];
        expect(alchemyBeatsSelling('/items/x')).toBeNull();
    });
});

describe('alchemyBeatsSellingText', () => {
    test('says the action, the figure and the gold rate', () => {
        expect(alchemyBeatsSellingText(1_300_000, 'transmute')).toBe(
            'Transmuting beats selling: +1.3M/hr over your gold rate'
        );
        expect(alchemyBeatsSellingText(31_000_000, 'coinify')).toBe(
            'Coinifying beats selling: +31.0M/hr over your gold rate'
        );
        expect(alchemyBeatsSellingText(2_000, 'decompose')).toBe(
            'Decomposing beats selling: +2.0K/hr over your gold rate'
        );
    });
});

describe('heldCopiesGainText', () => {
    test('says the copies held and what they earn over selling', () => {
        expect(heldCopiesGainText(32_300, 8)).toBe('Your 8: +258.4K over selling them');
        expect(heldCopiesGainText(40_000, 1_250)).toBe('Your 1,250: +50.0M over selling them');
    });

    test('nothing held, or no gain, says nothing', () => {
        expect(heldCopiesGainText(32_300, 0)).toBe('');
        expect(heldCopiesGainText(0, 8)).toBe('');
        expect(heldCopiesGainText(Number.NaN, 8)).toBe('');
    });
});
