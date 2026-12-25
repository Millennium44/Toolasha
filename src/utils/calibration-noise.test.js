import { describe, test, expect, vi } from 'vitest';

const prices = { '/items/milk': 20, '/items/cache': null };
vi.mock('../core/data-manager.js', () => ({
    default: {
        getActionDetails: (hrid) =>
            hrid === '/actions/milking/cow'
                ? {
                      dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 3 }],
                      rareDropTable: [{ itemHrid: '/items/cache', dropRate: 0.001, minCount: 1, maxCount: 1 }],
                  }
                : hrid === '/actions/combat/fly'
                  ? {}
                  : null,
    },
}));
vi.mock('./market-data.js', () => ({ getItemPrice: (hrid) => prices[hrid] ?? null }));
const chest = vi.hoisted(() => ({ value: 100_000 }));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => ({
        calculateExpectedValue: (hrid) =>
            hrid === '/items/cache' && chest.value ? { expectedValue: chest.value } : null,
    }),
}));

const { noiseOfRecord } = await import('./calibration-noise.js');

describe('noiseOfRecord', () => {
    const run = { actionHrid: '/actions/milking/cow', actionCount: 600 };

    test('sums every drop the action can roll, a chest at its opened value', () => {
        // Milk: E[c²] of 1..3 is 14/3, at 20 each; the cache: one in a thousand, at 100,000
        const noise = noiseOfRecord(run);
        expect(noise.variance).toBeCloseTo(1.25 * 600 * ((14 / 3) * 400 + 0.001 * 1e10), 0);
        expect(noise.maxValue).toBe(125_000);
    });

    test('is unknown, not zero, without tables or with a drop nothing prices', () => {
        expect(noiseOfRecord({ actionHrid: '/actions/combat/fly', actionCount: 10 })).toBeNull();
        expect(noiseOfRecord({ ...run, actionCount: 0 })).toBeNull();
        chest.value = null;
        expect(noiseOfRecord(run)).toBeNull();
        chest.value = 100_000;
    });
});
