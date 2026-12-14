/**
 * The enhancing panel's Philosopher's Mirror column.
 *
 * A mirror combines a +(L-1) and a +(L-2) into a +L. Each of those two items started life as a
 * base item, while the panel's Total Cost column is the bill for climbing a base item the player
 * already holds. The mirror route therefore costs one more base item than its two enhancement
 * bills say, and the column has to count it or every expensive base item looks mirror-cheap.
 */
import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => false, getSettingValue: () => false } }));
vi.mock('../../core/data-manager.js', () => ({ default: {} }));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null, on: () => {} } }));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => false,
    testerGearPrice: () => null,
    MIRROR_HRID: '/items/philosophers_mirror',
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    missingMaterialsButton: () => null,
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));

import { mirrorCostColumn, mirrorSummaryLine } from './enhancement-display.js';

/** Twenty levels of a steep hard-way climb */
const steep = Array.from({ length: 20 }, (_, i) => 1000 * 2 ** i);

describe('mirrorCostColumn', () => {
    test('+1 and +2 have no mirror route; +3 is the first', () => {
        const { levels } = mirrorCostColumn(steep, 1, 1);
        expect(levels[0]).toBeUndefined();
        expect(levels[1]).toBeUndefined();
        expect(levels[2]).toBeDefined();
    });

    test('the second base item the mirror route consumes is counted', () => {
        // +3 the hard way: 4,000. Mirroring a +2 (2,000) with a +1 (1,000) and a 500 mirror
        // looks like 3,500 — but the +1 had to be a whole second base item at 1,000.
        const { levels, mirrorStartLevel } = mirrorCostColumn(steep, 1000, 500);
        expect(levels[2].mirrorCost).toBe(2000 + 1000 + 500 + 1000);
        expect(levels[2].isMirrorCheaper).toBe(false);
        expect(mirrorStartLevel).not.toBe(3);
    });

    test('a mirrored level feeds the levels above it', () => {
        const { levels, mirrorStartLevel } = mirrorCostColumn(steep, 10, 100);
        // +3: 2,000 + 1,000 + a second 10 base + 100 beats 4,000
        expect(levels[2].mirrorCost).toBe(3110);
        expect(levels[2].isMirrorCheaper).toBe(true);
        // +4 combines the mirrored +3 (3,110), not the hard-way one (4,000), with the +2
        expect(levels[3].mirrorCost).toBe(3110 + 2000 + 10 + 100);
        expect(mirrorStartLevel).toBe(3);
    });

    test('Blessed Tea discounts the later mirror steps of the chain', () => {
        const plain = mirrorCostColumn(steep, 10, 100);
        const blessed = mirrorCostColumn(steep, 10, 100, 20, 0.5);
        // +3 is the first mirror level, so nothing before it can skip; +4 is run half the time
        expect(blessed.levels[2].mirrorCost).toBe(plain.levels[2].mirrorCost);
        expect(blessed.levels[3].mirrorCost).toBe(3110 + 0.5 * (2000 + 10 + 100));
        expect(blessed.levels[3].mirrorCost).toBeLessThan(plain.levels[3].mirrorCost);
    });

    test('an unmirrorable climb saves nothing', () => {
        const flat = Array.from({ length: 20 }, (_, i) => i + 1);
        const column = mirrorCostColumn(flat, 1000, 1000);
        expect(column.mirrorStartLevel).toBeNull();
        expect(column.totalSavings).toBe(0);
    });

    test('an unpriced base item leaves the column unquoted rather than dropping the second copy', () => {
        const column = mirrorCostColumn(steep, 0, 100);
        expect(column.levels[2]).toEqual({ mirrorCost: null, isMirrorCheaper: false });
        expect(column.levels[19].mirrorCost).toBeNull();
        expect(column.mirrorStartLevel).toBeNull();
        expect(column.totalSavings).toBe(0);
    });

    test('the start level and the savings stop at the target level', () => {
        // Mirrors pay off only from +10 on this climb, so a +8 target has none
        const late = Array.from({ length: 20 }, (_, i) => (i < 9 ? (i + 1) * 100 : 1000 * 2 ** i));
        const full = mirrorCostColumn(late, 10, 100);
        expect(full.mirrorStartLevel).toBe(10);
        const capped = mirrorCostColumn(late, 10, 100, 8);
        expect(capped.mirrorStartLevel).toBeNull();
        expect(capped.totalSavings).toBe(0);
        expect(capped.toLevel).toBe(8);
        // The per-level column is the same whatever the cap
        expect(capped.levels).toEqual(full.levels);

        const atTwelve = mirrorCostColumn(late, 10, 100, 12);
        expect(atTwelve.mirrorStartLevel).toBe(10);
        expect(atTwelve.totalSavings).toBe(late[11] - full.levels[11].mirrorCost);
        expect(atTwelve.totalSavings).toBeLessThan(full.totalSavings);
    });

    test('cheaper at +5 but not at a +6 target: the saving is quoted at +5, never as zero', () => {
        // +5 is a wall the mirror gets round; +6 is cheap again the hard way
        const costs = [100, 200, 300, 400, 100_000, 1000, ...Array.from({ length: 14 }, () => 1e9)];
        const column = mirrorCostColumn(costs, 10, 10, 6);
        expect(column.levels[4].isMirrorCheaper).toBe(true);
        expect(column.levels[5].isMirrorCheaper).toBe(false);
        expect(column.mirrorStartLevel).toBe(5);
        expect(column.savingsLevel).toBe(5);
        // +5 the hard way 100,000; mirrored: +4 (410) + +3 (310) + mirror 10 - base 10 = 720
        expect(column.totalSavings).toBe(100_000 - 720);

        const line = mirrorSummaryLine(
            {
                priced: true,
                cheaperLevels: [5],
                mirrorStartLevel: 5,
                totalSavings: column.totalSavings,
                targetLevel: 6,
                savingsLevel: column.savingsLevel,
            },
            String
        );
        expect(line).toContain('saves <strong>99280</strong> to +5.');
    });

    test('a level with no conventional price is never called mirror-cheaper', () => {
        // Unpriced protection leaves the level's footing null; null must not read as a free climb
        const costs = steep.map((cost, i) => (i === 9 ? null : cost));
        const column = mirrorCostColumn(costs, 10, 100);
        expect(column.levels[9].isMirrorCheaper).toBe(false);
        expect(column.savingsLevel).not.toBe(10);
        expect(column.totalSavings).toBeGreaterThan(0);
        const line = mirrorSummaryLine(
            { priced: true, mirrorStartLevel: null, totalSavings: 0, unpricedLevels: [10] },
            String
        );
        expect(line).toContain('no quote');
        expect(line).toContain('+10');
        expect(line).toContain('protection or a material has no market price');
    });

    test('a column with no priced level has no quote, not an infinite mirror cost', () => {
        // Every level's footing unpriced (a material with no price): the route has no finite total
        const column = mirrorCostColumn(
            steep.map(() => null),
            10,
            100
        );
        for (let level = 3; level <= 20; level++) {
            expect(column.levels[level - 1]).toEqual({ mirrorCost: null, isMirrorCheaper: false });
        }
        expect(column.mirrorStartLevel).toBeNull();
        expect(column.totalSavings).toBe(0);
    });

    test('an unpriced mirror is not a free one', () => {
        const column = mirrorCostColumn(steep, 1000, 0);
        expect(column.levels[2].mirrorCost).toBeNull();
        expect(column.mirrorStartLevel).toBeNull();
    });
});
