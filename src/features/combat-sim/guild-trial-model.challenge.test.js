import { describe, test, expect } from 'vitest';
import {
    validateTrialScenario,
    skillingSuccessAtTier,
    fitSkillingSuccessCurve,
    anchorSkillingSuccessCurve,
} from './guild-trial-model.js';
import { levelFromTier } from '../guild/guild-trials-math.js';

const curveMember = { effectiveLevel: levelFromTier(3), successBonus: 0 };

describe('guild skilling success base factor', () => {
    test('a member at the trial level succeeds at 70%', () => {
        expect(skillingSuccessAtTier(curveMember, 3)).toBeCloseTo(0.7, 10);
    });

    test('a success bonus (Challenge Success reads as one) multiplies the base', () => {
        expect(skillingSuccessAtTier({ ...curveMember, successBonus: 0.1 }, 3)).toBeCloseTo(0.77, 10);
    });

    test('a measured rate inverts back to a curve through that rate with the default base', () => {
        // 77% measured 10 levels under the trial: the curve has to land back on 77% at that tier
        const anchored = anchorSkillingSuccessCurve({ tier: 3, successRate: 0.77 });
        expect(skillingSuccessAtTier(anchored, 3)).toBeCloseTo(0.77, 10);
        // under the 0.8 base the same reading would have meant a different (lower) effective level
        const oldAnchored = anchorSkillingSuccessCurve({ tier: 3, successRate: 0.77 }, 0, 0.8);
        expect(oldAnchored.effectiveLevel).not.toBeCloseTo(anchored.effectiveLevel, 3);
        expect(skillingSuccessAtTier({ ...oldAnchored, baseRate: 0.8 }, 3)).toBeCloseTo(0.77, 10);
    });

    test('a capped Enhancing reading keeps 100% at its own level on either base', () => {
        const reading = { tier: 3, successRate: 1, trialHrid: '/guild_skilling/enhancing' };
        const t = anchorSkillingSuccessCurve(reading);
        expect(t.successBonus).toBeCloseTo(1 / 0.7 - 1, 10);
        expect(skillingSuccessAtTier(t, 3)).toBeCloseTo(1, 10);
        expect(anchorSkillingSuccessCurve(reading, 0, 0.8).successBonus).toBeCloseTo(0.25, 10);
    });

    test('uncapped readings fit the bend with the default base', () => {
        const curve = { effectiveLevel: levelFromTier(6) + 15, successBonus: 0.2, baseRate: 0.7 };
        const readings = [2, 5, 9, 12].map((tier) => ({ tier, successRate: skillingSuccessAtTier(curve, tier) }));
        const fitted = fitSkillingSuccessCurve(readings);
        expect(fitted).not.toBeNull();
        for (const r of readings) {
            expect(skillingSuccessAtTier({ ...fitted, baseRate: 0.7 }, r.tier)).toBeCloseTo(r.successRate, 3);
        }
    });

    test('a validated scenario carries the base to the workers, which cannot read the hostname', () => {
        const base = {
            kind: 'skilling',
            trialHrid: '/guild_skilling/crafting',
            baseWork: 100,
            seconds: 10,
            runs: 2,
            seed: 1,
            members: [{ ...curveMember, workPower: 100, actionSeconds: 1, referenceTier: 3 }],
        };
        const validated = validateTrialScenario(base);
        expect(validated.skillingBaseRate).toBe(0.7);
        expect(validated.members[0].baseRate).toBe(0.7);
        expect(validated.members[0].successRate).toBeCloseTo(0.7, 10);
        // the worker revalidates a scenario the main thread already stamped
        const again = validateTrialScenario(validated);
        expect(again.members[0].baseRate).toBe(0.7);
        expect(skillingSuccessAtTier(again.members[0], 3)).toBeCloseTo(0.7, 10);
        // a base stamped on a roster member never overrides the scenario's decision
        const restamped = validateTrialScenario({ ...base, members: [{ ...base.members[0], baseRate: 0.8 }] });
        expect(restamped.members[0].baseRate).toBe(0.7);
    });
});

describe('a capped reading in a skill that can carry Challenge Success', () => {
    const capped = { tier: 3, successRate: 1, trialHrid: '/guild_skilling/crafting' };

    test('at the 0.7 base it takes the steepest curve through the reading, as Enhancing does', () => {
        const curve = anchorSkillingSuccessCurve(capped, 0, 0.7);
        expect(curve.successBonus).toBeCloseTo(1 / 0.7 - 1, 10);
        expect(curve.effectiveLevel).toBe(levelFromTier(3));
        expect(curve.successLowerBound).toBe(true);
        // Never above what a member with a real 2% bonus at effective level 202 would get at tier 12
        // (Codex #1246 example: 65.8%), so the "lower bound" label holds
        expect(skillingSuccessAtTier({ ...curve, baseRate: 0.7 }, 12)).toBeLessThanOrEqual(0.658 + 1e-9);
    });

    test('at a 0.8 base, where only Enhancing carries a bonus, the no-bonus anchor is unchanged', () => {
        const curve = anchorSkillingSuccessCurve(capped, 0, 0.8);
        expect(curve.successBonus).toBe(0);
        expect(curve.effectiveLevel).toBeGreaterThan(levelFromTier(3));
    });
});
