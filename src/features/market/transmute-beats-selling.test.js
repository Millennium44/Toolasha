/**
 * Whether transmuting beats selling, read from the tooltip's own "Instead of selling" routes.
 * Hard fixtures: a coinify that wins while transmute does not, a route with no gold rate charged, a partial
 * figure, a tie, and a route list that carries both.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const world = vi.hoisted(() => ({ routes: [] }));
vi.mock('./alchemy-instead-of-buying.js', () => ({
    liveSellRoutes: () => ({ sellValue: 100, routes: world.routes }),
}));

const { transmuteBeatsSelling, transmuteBeatsSellingText } = await import('./transmute-beats-selling.js');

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
});

describe('transmuteBeatsSelling', () => {
    test('a winning transmute route gives its gain per hour over the gold rate', () => {
        world.routes = [route()];
        expect(transmuteBeatsSelling('/items/x')).toEqual({ gainPerHour: 10_000 });
    });

    test('finds the transmute route among others', () => {
        world.routes = [route({ actionType: 'coinify', margin: 900 }), route()];
        expect(transmuteBeatsSelling('/items/x').gainPerHour).toBe(10_000);
    });

    test('a coinify that wins alone is not a transmute', () => {
        world.routes = [route({ actionType: 'coinify' })];
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
    });

    test('no route at all: selling wins', () => {
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
    });

    test('no gold rate set: nothing charged, so no claim over a rate', () => {
        world.routes = [route({ timeCostPerUnit: 0 })];
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
    });

    test('a partial figure (an output unpriced) is not a claim', () => {
        world.routes = [route({ partlyUnpriced: true })];
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
        world.routes = [route({ unpriced: ['/items/gem'] })];
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
    });

    test('a tie or a loss gives nothing', () => {
        world.routes = [route({ margin: 0 })];
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
        world.routes = [route({ margin: -5 })];
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
    });

    test('a route with no duration is not worked out', () => {
        world.routes = [route({ secondsPerUnit: 0 })];
        expect(transmuteBeatsSelling('/items/x')).toBeNull();
    });
});

describe('transmuteBeatsSellingText', () => {
    test('says the figure and the gold rate', () => {
        expect(transmuteBeatsSellingText(1_300_000)).toBe('Transmuting beats selling: +1.3M/hr over your gold rate');
    });
});
