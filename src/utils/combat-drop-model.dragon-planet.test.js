/**
 * 2026-12-04 patch: the client's getScaledDropRate multiplier per tier went from `1 + 0.1 * tier` to
 * `1 + 0.2 * tier`, still capped at certainty. Driven through the real call paths (scaledDropRate,
 * effectiveDropRate, dungeonChestItems). An explicit `false` rules flag (a sim payload built from data without
 * the patch) still takes the old multiplier.
 */
import { describe, test, expect } from 'vitest';
import { scaledDropRate, effectiveDropRate } from './combat-drop-model.js';
import { dungeonChestItems, refinementRewardRate } from './dungeon-chest-luck.js';

describe('scaledDropRate tier multiplier', () => {
    test('(1 + 0.2 t) * (rate + perTier * t)', () => {
        expect(scaledDropRate(0.2, 0.05, 2)).toBeCloseTo(1.4 * 0.3, 12);
        expect(scaledDropRate(0.1, 0, 5)).toBeCloseTo(0.2, 12);
    });

    test('an explicit rules flag decides, and anything but a boolean is the current rules', () => {
        expect(scaledDropRate(0.2, 0.05, 2, true)).toBeCloseTo(1.4 * 0.3, 12);
        expect(scaledDropRate(0.2, 0.05, 2, false)).toBeCloseTo(1.2 * 0.3, 12);
        expect(scaledDropRate(0.2, 0.05, 2, undefined)).toBeCloseTo(1.4 * 0.3, 12);
    });

    test('tier 0 is the raw rate under both, and the cap and floor hold', () => {
        for (const rules of [true, false]) {
            expect(scaledDropRate(0.37, 0.2, 0, rules)).toBeCloseTo(0.37, 12);
            expect(scaledDropRate(0.9, 0.2, 5, rules)).toBe(1);
            expect(scaledDropRate(-1, 0, 3, rules)).toBe(0);
        }
    });

    test('effectiveDropRate follows it for a common drop and leaves a rare drop unscaled', () => {
        const common = { dropRate: 0.1, dropRatePerDifficultyTier: 0, isRare: false };
        expect(effectiveDropRate(common, 5)).toBeCloseTo(0.2, 12);
        expect(effectiveDropRate({ ...common, isRare: true }, 5)).toBeCloseTo(0.1, 12);
    });

    test('dungeonChestItems: a reward that reaches certainty at T5 on this multiplier', () => {
        const table = [{ itemHrid: '/items/bonus_box', dropRate: 0.55, dropRatePerDifficultyTier: 0 }];
        const zone = { combatZoneInfo: { dungeonInfo: { rewardDropTable: table } } };
        // 0.55 * 2.0 = 1.1: capped at certainty, so a guaranteed chest
        expect(dungeonChestItems(zone, 5).has('/items/bonus_box')).toBe(true);
    });

    test('a run rules flag decides the chest list, the refinement rate and a common drop', () => {
        const table = [
            { itemHrid: '/items/bonus_box', dropRate: 0.55, dropRatePerDifficultyTier: 0 },
            { itemHrid: '/items/chimerical_refinement_chest', dropRate: 0.1, dropRatePerDifficultyTier: 0 },
        ];
        const zone = { combatZoneInfo: { dungeonInfo: { rewardDropTable: table } } };
        const common = { dropRate: 0.1, dropRatePerDifficultyTier: 0, isRare: false };
        expect(dungeonChestItems(zone, 5, true).has('/items/bonus_box')).toBe(true);
        expect(refinementRewardRate(zone, 5, true).rate).toBeCloseTo(0.2, 12);
        expect(effectiveDropRate(common, 5, undefined, true)).toBeCloseTo(0.2, 12);
        expect(dungeonChestItems(zone, 5, false).has('/items/bonus_box')).toBe(false);
        expect(refinementRewardRate(zone, 5, false).rate).toBeCloseTo(0.15, 12);
        expect(effectiveDropRate(common, 5, undefined, false)).toBeCloseTo(0.15, 12);
        // No flag: the current rules
        expect(refinementRewardRate(zone, 5).rate).toBeCloseTo(0.2, 12);
    });
});
