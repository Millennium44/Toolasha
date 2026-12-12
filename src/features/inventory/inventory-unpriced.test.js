import { describe, test, expect } from 'vitest';
import { summarizeTileValues, unpricedTitle } from './inventory-unpriced.js';

const tile = (dataset) => ({ dataset });

describe('summarizeTileValues with a partially priced tile', () => {
    test('counts the value and reports the tile so the total can read "at least"', () => {
        const { total, unpriced } = summarizeTileValues(
            [tile({ askValue: '3000', partialValue: 'Small Treasure Chest' }), tile({ askValue: '500' })],
            'askValue'
        );
        expect(total).toBe(3500);
        expect(unpriced).toHaveLength(1);
        expect(unpricedTitle(unpriced)).toBe('Counted on real-priced contents only: Small Treasure Chest');
    });

    test('a really priced tile adds no flag, and a missing price keeps its own wording', () => {
        expect(summarizeTileValues([tile({ askValue: '500' })], 'askValue').unpriced).toEqual([]);
        const { unpriced } = summarizeTileValues(
            [tile({ askValue: '0', expectPrice: 'Gem' }), tile({ askValue: '9', partialValue: 'Chest' })],
            'askValue'
        );
        expect(unpricedTitle(unpriced)).toBe(
            'Not included, no market price: Gem\nCounted on real-priced contents only: Chest'
        );
    });
});
