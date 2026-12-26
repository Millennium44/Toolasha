import { describe, test, expect, vi } from 'vitest';
import {
    cheapestEnhancedBase,
    upgradeLandingCosts,
    upgradeLandingText,
    upgradeOutputLevels,
} from './upgrade-enhancement.js';

describe('upgradeOutputLevels', () => {
    test('a +0 input stays +0', () => {
        expect(upgradeOutputLevels(0)).toEqual([{ level: 0, weight: 1 }]);
    });

    test('70% of the level, with the decimal as the chance of one more', () => {
        const levels = upgradeOutputLevels(5);
        expect(levels.map((l) => l.level)).toEqual([3, 4]);
        expect(levels[0].weight).toBeCloseTo(0.5, 10);
        expect(levels[1].weight).toBeCloseTo(0.5, 10);

        const ten = upgradeOutputLevels(10);
        expect(ten).toEqual([{ level: 7, weight: 1 }]);

        const three = upgradeOutputLevels(3);
        expect(three[0].level).toBe(2);
        expect(three[1].weight).toBeCloseTo(0.1, 10);
    });

    test('a retaining recipe keeps the full level', () => {
        expect(upgradeOutputLevels(7, { retainAll: true })).toEqual([{ level: 7, weight: 1 }]);
    });
});

describe('cheapestEnhancedBase', () => {
    const run = (prices, overrides = {}) =>
        cheapestEnhancedBase({
            targetLevel: 7,
            inputsCost: 100,
            basePrice: (level) => prices[level] ?? null,
            finishCost: (from) => (7 - from) * 50,
            ...overrides,
        });

    test('100% landing: base and inputs, nothing to finish', () => {
        expect(run({ 10: 40 })).toMatchObject({
            baseLevel: 10,
            cost: 140,
            worstCost: 140,
            finish: 0,
            noEnhanceChance: 1,
            landings: [{ level: 7, weight: 1, finishCost: 0 }],
        });
    });

    test('fractional below the target: weighted cost, the odds and the worst case', () => {
        const best = run({ 9: 20 });
        expect(best.cost).toBeCloseTo(100 + 20 + 0.7 * 50, 9);
        expect(best.worstCost).toBe(170);
        expect(best.noEnhanceChance).toBeCloseTo(0.3, 9);
    });

    test('above the target counts as reaching it, with no credit', () => {
        const finishCost = vi.fn();
        const best = run({ 11: 60 }, { finishCost });
        expect(best).toMatchObject({ cost: 160, noEnhanceChance: 1 });
        expect(best.landings.map((l) => l.level)).toEqual([7, 8]);
        expect(finishCost).not.toHaveBeenCalled();
    });

    test('an unpriced level, a price of 0 and an unpriced finish are skipped, never 0', () => {
        expect(run({ 8: 0, 10: 40 }).baseLevel).toBe(10);
        expect(run({ 9: 1, 10: 40 }, { finishCost: () => null }).baseLevel).toBe(10);
        expect(run({ 9: 1 }, { finishCost: () => null })).toBeNull();
        expect(run({ 10: 40 }, { inputsCost: null })).toBeNull();
    });

    test('target +0 is never offered, and the plain base only when asked for', () => {
        expect(run({ 0: 1, 10: 40 }, { targetLevel: 0 })).toBeNull();
        expect(run({ 0: 1 })).toBeNull();
        expect(run({ 0: 1 }, { minBaseLevel: 0 })).toMatchObject({ baseLevel: 0, cost: 451 });
    });

    test('nothing at or over `below` is returned, and it is not finished either', () => {
        const finishCost = vi.fn(() => 5);
        expect(run({ 5: 40, 10: 40 }, { below: 140, finishCost })).toBeNull();
        expect(finishCost).not.toHaveBeenCalled();
    });
});

describe('upgradeLandingText', () => {
    const text = (base, targetLevel) => upgradeLandingText(upgradeLandingCosts(base, targetLevel, () => 1));
    test.each([
        [10, 7, 'always +7'],
        [9, 7, '30% +7, else enhance from +6'],
        [11, 7, '30% +7, 70% +8'],
        [5, 7, '50% +3, 50% +4, then enhance from there'],
        [10, 9, 'always +7, then enhance from there'],
        [0, 7, 'then enhance from +0'],
    ])('base +%s for +%s: %s', (base, targetLevel, expected) => {
        expect(text(base, targetLevel)).toBe(expected);
    });
});
