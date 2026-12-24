import { describe, test, expect } from 'vitest';
import {
    expectedProcessedItems,
    expectedProcessedItemsWithAbundance,
    processingConversions,
} from './gathering-processing.js';

describe('processingConversions', () => {
    test('maps each raw resource to its processed material and the raw count one takes', () => {
        const conversions = processingConversions({
            '/actions/milking/cow': {
                type: '/action_types/milking',
                dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
            '/actions/cheesesmithing/cheese': {
                type: '/action_types/cheesesmithing',
                inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
            '/actions/crafting/lumber': {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: '/items/log', count: 2 }],
                outputItems: [{ itemHrid: '/items/lumber', count: 1 }],
            },
            // Not a processing skill, so not something Processing performs
            '/actions/cooking/donut': {
                type: '/action_types/cooking',
                inputItems: [{ itemHrid: '/items/egg', count: 1 }],
                outputItems: [{ itemHrid: '/items/donut', count: 1 }],
            },
        });

        expect(conversions.get('/items/milk')).toEqual({ outputItemHrid: '/items/cheese', conversionRatio: 2 });
        expect(conversions.get('/items/log')).toEqual({ outputItemHrid: '/items/lumber', conversionRatio: 2 });
        expect(conversions.has('/items/egg')).toBe(false);
    });

    test('no game data is no conversions', () => {
        expect(processingConversions(null).size).toBe(0);
    });
});

describe('expectedProcessedItems', () => {
    // 2026-12-23 patch: "a leftover odd item has a 50% chance to give 1 processed item"
    test.each([
        [1, 0.5],
        [2, 1],
        [3, 1.5],
        [4, 2],
    ])('a stack of %i converts to %f on average', (count, expected) => {
        expect(expectedProcessedItems({ dropRate: 1, minCount: count, maxCount: count }, 2, 0, 1)).toBeCloseTo(
            expected,
            12
        );
    });

    test('drop rate, gathering quantity and efficiency all scale it', () => {
        const drop = { dropRate: 0.1, minCount: 1, maxCount: 3 };
        expect(expectedProcessedItems(drop, 2, 0.25, 1.4)).toBeCloseTo((0.1 * 2 * 1.25 * 1.4) / 2, 12);
    });
});

describe('expectedProcessedItemsWithAbundance', () => {
    const drop = { itemHrid: '/items/milk', dropRate: 1, minCount: 2, maxCount: 6 };

    test('no chance is exactly the plain expectation', () => {
        expect(expectedProcessedItemsWithAbundance(drop, 2, 0.2, 1.3, 0)).toBe(
            expectedProcessedItems(drop, 2, 0.2, 1.3)
        );
        expect(expectedProcessedItemsWithAbundance(drop, 2, 0.2, 1.3)).toBe(expectedProcessedItems(drop, 2, 0.2, 1.3));
    });

    test('weights the plain stack and the tripled one (after the gathering quantity) by the chance', () => {
        const plain = expectedProcessedItems(drop, 2, 0.2, 1.3);
        const tripled = expectedProcessedItems(drop, 2, 3 * 1.2 - 1, 1.3);
        expect(expectedProcessedItemsWithAbundance(drop, 2, 0.2, 1.3, 0.04)).toBeCloseTo(
            0.96 * plain + 0.04 * tripled,
            12
        );
        expect(tripled).toBeGreaterThan(plain);
    });
});
