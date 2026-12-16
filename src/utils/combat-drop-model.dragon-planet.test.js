/**
 * 2026-12-04 patch, test server: the client's getScaledDropRate multiplier per tier went from
 * `1 + 0.1 * tier` to `1 + 0.2 * tier`, still capped at certainty. Driven through the real
 * call paths (scaledDropRate, effectiveDropRate, dungeonChestItems) with the host stubbed.
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { scaledDropRate, effectiveDropRate } from './combat-drop-model.js';
import { dungeonChestItems, refinementRewardRate } from './dungeon-chest-luck.js';

const onTestServer = () => vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
const onLive = () => vi.stubGlobal('location', { hostname: 'www.milkywayidle.com' });

afterEach(() => vi.unstubAllGlobals());

describe('scaledDropRate tier multiplier', () => {
    test('test server: (1 + 0.2 t) * (rate + perTier * t)', () => {
        onTestServer();
        expect(scaledDropRate(0.2, 0.05, 2)).toBeCloseTo(1.4 * 0.3, 12);
        expect(scaledDropRate(0.1, 0, 5)).toBeCloseTo(0.2, 12);
    });

    test('live: (1 + 0.1 t) * (rate + perTier * t)', () => {
        onLive();
        expect(scaledDropRate(0.2, 0.05, 2)).toBeCloseTo(1.2 * 0.3, 12);
        expect(scaledDropRate(0.1, 0, 5)).toBeCloseTo(0.15, 12);
    });

    test('an explicit rules flag (a sim payload, test-server rules on a live client) wins over the host', () => {
        onLive();
        expect(scaledDropRate(0.2, 0.05, 2, true)).toBeCloseTo(1.4 * 0.3, 12);
        onTestServer();
        expect(scaledDropRate(0.2, 0.05, 2, false)).toBeCloseTo(1.2 * 0.3, 12);
        // Anything but a boolean asks the host, as before
        expect(scaledDropRate(0.2, 0.05, 2, undefined)).toBeCloseTo(1.4 * 0.3, 12);
    });

    test('tier 0 is the raw rate under both, and the cap and floor hold', () => {
        for (const host of [onTestServer, onLive]) {
            host();
            expect(scaledDropRate(0.37, 0.2, 0)).toBeCloseTo(0.37, 12);
            expect(scaledDropRate(0.9, 0.2, 5)).toBe(1);
            expect(scaledDropRate(-1, 0, 3)).toBe(0);
        }
    });

    test('effectiveDropRate follows it for a common drop and leaves a rare drop unscaled', () => {
        onTestServer();
        const common = { dropRate: 0.1, dropRatePerDifficultyTier: 0, isRare: false };
        expect(effectiveDropRate(common, 5)).toBeCloseTo(0.2, 12);
        expect(effectiveDropRate({ ...common, isRare: true }, 5)).toBeCloseTo(0.1, 12);
        onLive();
        expect(effectiveDropRate(common, 5)).toBeCloseTo(0.15, 12);
    });

    test('dungeonChestItems: a reward that reaches certainty at T5 only on the new multiplier', () => {
        const table = [{ itemHrid: '/items/bonus_box', dropRate: 0.55, dropRatePerDifficultyTier: 0 }];
        const zone = { combatZoneInfo: { dungeonInfo: { rewardDropTable: table } } };
        onLive();
        // 0.55 * 1.5 = 0.825: not guaranteed, falls back to the default chest list
        expect(dungeonChestItems(zone, 5).has('/items/bonus_box')).toBe(false);
        onTestServer();
        // 0.55 * 2.0 = 1.1: capped at certainty, so a guaranteed chest
        expect(dungeonChestItems(zone, 5).has('/items/bonus_box')).toBe(true);
    });

    test('a run rules flag wins over the host for the chest list, the refinement rate and a common drop', () => {
        const table = [
            { itemHrid: '/items/bonus_box', dropRate: 0.55, dropRatePerDifficultyTier: 0 },
            { itemHrid: '/items/chimerical_refinement_chest', dropRate: 0.1, dropRatePerDifficultyTier: 0 },
        ];
        const zone = { combatZoneInfo: { dungeonInfo: { rewardDropTable: table } } };
        const common = { dropRate: 0.1, dropRatePerDifficultyTier: 0, isRare: false };
        // A live client simulating on test-server rules
        onLive();
        expect(dungeonChestItems(zone, 5, true).has('/items/bonus_box')).toBe(true);
        expect(refinementRewardRate(zone, 5, true).rate).toBeCloseTo(0.2, 12);
        expect(effectiveDropRate(common, 5, undefined, true)).toBeCloseTo(0.2, 12);
        // And the other way round
        onTestServer();
        expect(dungeonChestItems(zone, 5, false).has('/items/bonus_box')).toBe(false);
        expect(refinementRewardRate(zone, 5, false).rate).toBeCloseTo(0.15, 12);
        expect(effectiveDropRate(common, 5, undefined, false)).toBeCloseTo(0.15, 12);
        // No flag: the host, as before
        expect(refinementRewardRate(zone, 5).rate).toBeCloseTo(0.2, 12);
    });
});
