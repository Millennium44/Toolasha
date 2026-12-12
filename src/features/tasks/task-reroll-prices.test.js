import { describe, expect, test } from 'vitest';
import { coinRerollPrice, coinRerollSpent } from './task-reroll-prices.js';

describe('the coin reroll ladder (the game: 10000 * 2 ** min(count, 5))', () => {
    test('the next price doubles to 320K and stays there', () => {
        expect([0, 1, 2, 3, 4, 5, 6, 9, 40].map(coinRerollPrice)).toEqual([
            10000, 20000, 40000, 80000, 160000, 320000, 320000, 320000, 320000,
        ]);
    });

    test('what was spent is the sum of the ladder, not count times a price', () => {
        expect([0, 1, 2, 3, 6, 7, 10].map(coinRerollSpent)).toEqual([0, 10000, 30000, 70000, 630000, 950000, 1910000]);
    });

    test('a missing, negative or fractional count reads as the rerolls it can be', () => {
        expect(coinRerollPrice(undefined)).toBe(10000);
        expect(coinRerollPrice(-3)).toBe(10000);
        expect(coinRerollSpent(NaN)).toBe(0);
        expect(coinRerollSpent(null)).toBe(0);
        expect(coinRerollSpent(2.9)).toBe(30000);
    });
});
