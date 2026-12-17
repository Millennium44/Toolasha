import { describe, test, expect } from 'vitest';
import { netInputPerAttempt, attemptsFromStack } from './transmute-self-return.js';

describe('transmute self-return arithmetic', () => {
    test('stack over (bulk - p x s)', () => {
        expect(attemptsFromStack(100, 1, 0.575, 0.35)).toBe(125);
        expect(attemptsFromStack(100, 10, 0.5, 2)).toBe(11);
    });
    test('no self-return, or one that covers the whole attempt, is the bulk count', () => {
        expect(netInputPerAttempt(1, 0.5, 0)).toEqual({ perAttempt: 1, isEstimated: false });
        expect(netInputPerAttempt(1, 0.5, 2)).toEqual({ perAttempt: 1, isEstimated: false });
        expect(attemptsFromStack(0, 1, 0.5, 0.2)).toBe(0);
    });
});
