import { describe, test, expect } from 'vitest';
import { summarizeTileValues, unpricedTitle, totalMark } from './inventory-unpriced.js';

const tile = (dataset) => ({ dataset });

describe('summarizeTileValues with a partially priced tile', () => {
    test('counts the value and reports the tile so the total can read "at least"', () => {
        const { total, unpriced } = summarizeTileValues(
            [tile({ askValue: '3000', partialValue: 'Small Treasure Chest' }), tile({ askValue: '500' })],
            'askValue'
        );
        expect(total).toBe(3500);
        expect(unpriced).toHaveLength(1);
        expect(unpricedTitle(unpriced)).toBe('Counted, but not fully priced from orders: Small Treasure Chest');
    });

    test('a really priced tile adds no flag, and a missing price keeps its own wording', () => {
        expect(summarizeTileValues([tile({ askValue: '500' })], 'askValue').unpriced).toEqual([]);
        const { unpriced } = summarizeTileValues(
            [tile({ askValue: '0', expectPrice: 'Gem' }), tile({ askValue: '9', partialValue: 'Chest' })],
            'askValue'
        );
        expect(unpricedTitle(unpriced)).toBe(
            'Not included, no market price: Gem\nCounted, but not fully priced from orders: Chest'
        );
    });
});

describe('a chest counted with its unpriced key not taken off', () => {
    test('the total on that side reads "~", not "at least", and says why', () => {
        const tiles = [
            tile({ askValue: '3000', keyUnpricedAsk: 'Pirate Chest' }),
            tile({ askValue: '0', expectPrice: 'Gem' }),
        ];
        const { total, unpriced } = summarizeTileValues(tiles, 'askValue');

        expect(total).toBe(3000);
        expect(totalMark(unpriced)).toBe('~');
        expect(unpricedTitle(unpriced)).toBe(
            'Not included, no market price: Gem\nChest key has no price and is not taken off: Pirate Chest'
        );
    });

    test('the other side, and a list without one, keep their own marks', () => {
        const chest = tile({ askValue: '3000', bidValue: '2000', keyUnpricedAsk: 'Pirate Chest' });
        expect(totalMark(summarizeTileValues([chest], 'bidValue').unpriced)).toBe('');
        expect(totalMark(['Gem'])).toBe('\u2265');
    });
});
