import { describe, test, expect, vi } from 'vitest';
import { describeChestValue, valueMark, MINIMUM_MARK, GUESS_MARK } from './chest-value-minimum.js';

describe('describeChestValue', () => {
    test('nothing priced the chest: null, so the caller reads its own price', () => {
        expect(describeChestValue(null, () => 1)).toBeNull();
        expect(describeChestValue({ expectedValue: 0, estimatedCount: 0, isPartial: true }, () => 1)).toBeNull();
    });

    test('estimated contents: the firm value, a minimum, even when it is 0 or unavailable', () => {
        const ev = { expectedValue: 900, estimatedCount: 2, isPartial: false };
        expect(describeChestValue(ev, () => 120)).toEqual({ value: 120, minimum: true });
        expect(describeChestValue(ev, () => 0)).toEqual({ value: 0, minimum: true });
        expect(describeChestValue(ev, () => null)).toEqual({ value: 0, minimum: true });
        expect(describeChestValue(ev, () => NaN)).toEqual({ value: 0, minimum: true });
    });

    test('a positive figure with no estimate stands, and is a minimum only when a content is unpriced', () => {
        const firm = vi.fn();
        expect(describeChestValue({ expectedValue: 500, estimatedCount: 0, isPartial: false }, firm)).toEqual({
            value: 500,
            minimum: false,
        });
        expect(describeChestValue({ expectedValue: 500, estimatedCount: 0, isPartial: true }, firm)).toEqual({
            value: 500,
            minimum: true,
        });
        expect(firm).not.toHaveBeenCalled();
    });
});

describe('valueMark for a key costed from estimated materials', () => {
    test('is a "~" with the reason, and a floor beside it keeps both reasons', () => {
        const mark = valueMark({ keyGuess: true });
        expect(mark.prefix).toBe(GUESS_MARK);
        expect(mark.title).toContain('key');
        expect(valueMark({ keyGuess: true, minimum: true }).prefix).toBe(GUESS_MARK);
        expect(valueMark({}).prefix).toBe('');
    });
});

describe('valueMark', () => {
    test('a minimum is a floor mark, a guess alone is a tilde, neither is nothing', () => {
        expect(valueMark({ minimum: true }).prefix).toBe(MINIMUM_MARK);
        expect(valueMark({ guess: true }).prefix).toBe(GUESS_MARK);
        expect(valueMark({ minimum: true, guess: true }).title).toContain('value map');
        expect(valueMark({})).toEqual({ prefix: '', title: '' });
        expect(valueMark()).toEqual({ prefix: '', title: '' });
    });
});

describe('valueMark for a profit over an unpriced input', () => {
    test('is a tilde, never at-least: the profit is overstated, not a floor', () => {
        const mark = valueMark({ unpricedInput: true });
        expect(mark.prefix).toBe('~');
        expect(mark.title).toContain('no price');
        expect(valueMark({ unpricedInput: true, minimum: true }).prefix).toBe('~');
    });

    test('a plain figure carries no mark', () => {
        expect(valueMark({ unpricedInput: false }).prefix).toBe('');
    });
});
