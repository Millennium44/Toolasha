import { describe, test, expect, vi } from 'vitest';

const prices = { '/items/milk': 20, '/items/cache': null };
const actions = vi.hoisted(() => ({
    '/actions/milking/cow': {
        dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 3 }],
        rareDropTable: [{ itemHrid: '/items/cache', dropRate: 0.001, minCount: 1, maxCount: 1 }],
    },
    '/actions/combat/fly': {},
}));
const work = vi.hoisted(() => ({ prices: 0, priceVersion: 1, stamp: 'a' }));
vi.mock('../core/data-manager.js', () => ({ default: { getActionDetails: (hrid) => actions[hrid] ?? null } }));
vi.mock('../api/marketplace.js', () => ({
    default: {
        get priceVersion() {
            return work.priceVersion;
        },
    },
}));
vi.mock('./enhancement-input-pricing.js', () => ({ pricingStamp: () => work.stamp }));
vi.mock('./market-data.js', () => ({
    getItemPrice: (hrid) => {
        work.prices += 1;
        return prices[hrid] ?? null;
    },
}));
const chest = vi.hoisted(() => ({ value: 100_000, generation: 0, completions: 1 }));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => ({
        generation: chest.generation,
        completions: chest.completions,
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
        chest.generation += 1;
        expect(noiseOfRecord(run)).toBeNull();
        chest.value = 100_000;
        chest.completions += 1;
        expect(noiseOfRecord(run)).not.toBeNull();
    });

    test('a redraw with nothing changed prices nothing, and a new run of the action reuses the figure', () => {
        work.priceVersion += 1;
        const first = noiseOfRecord(run);
        const priced = work.prices;
        expect(priced).toBeGreaterThan(0);

        expect(noiseOfRecord(run)).toEqual(first);
        // A new run scales the kept figure by its own count, so the pooled allowance moves with it
        const longer = noiseOfRecord({ ...run, actionCount: 1200 });
        expect(longer.variance).toBeCloseTo(first.variance * 2, 0);
        expect(longer.maxValue).toBe(first.maxValue);
        expect(work.prices).toBe(priced);
    });

    test('a price refresh, a pricing change and a game patch each work it out again', () => {
        const before = noiseOfRecord(run);

        prices['/items/milk'] = 40;
        work.priceVersion += 1;
        const refreshed = noiseOfRecord(run);
        expect(refreshed.variance).toBeGreaterThan(before.variance);

        prices['/items/milk'] = 20;
        work.stamp = 'b';
        expect(noiseOfRecord(run)).toEqual(before);

        const patched = actions['/actions/milking/cow'];
        actions['/actions/milking/cow'] = { dropTable: patched.dropTable };
        expect(noiseOfRecord(run).variance).toBeLessThan(before.variance);
        actions['/actions/milking/cow'] = patched;
    });
});
