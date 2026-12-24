import { describe, expect, test, vi } from 'vitest';

vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 1 } }));

import { enhanceHandoffCopy } from './self-enhance-ladder.js';

const CAPE = '/items/sinister_cape';
const bag = (level, count = 1) => ({
    itemHrid: CAPE,
    enhancementLevel: level,
    count,
    itemLocationHrid: '/item_locations/inventory',
    hash: `h${level}`,
});
const worn = (level) => ({ ...bag(level), itemLocationHrid: '/item_locations/back', hash: `w${level}` });

describe('enhanceHandoffCopy never preselects the copy the ladder protects', () => {
    test('the only copy, +6 in the bag: nothing is preselected', () => {
        expect(enhanceHandoffCopy(CAPE, 8, [bag(6)])).toBeNull();
    });

    test('+9 in the bag beside a worn +3: the +9 is not offered as a stand-in', () => {
        expect(enhanceHandoffCopy(CAPE, 12, [bag(9), worn(3)])).toBeNull();
    });

    test('a lower bag copy still stands in for a worn ladder copy', () => {
        expect(enhanceHandoffCopy(CAPE, 12, [bag(9), worn(3), bag(1)])).toMatchObject({
            hash: 'h1',
            substitute: true,
        });
    });

    test('the second of a stack of +9 is the spare and is preselected', () => {
        expect(enhanceHandoffCopy(CAPE, 12, [bag(9, 3)])).toMatchObject({ hash: 'h9', substitute: false });
    });

    test('a sole copy under +5 is the ladder copy', () => {
        expect(enhanceHandoffCopy(CAPE, 8, [bag(4)])).toMatchObject({ hash: 'h4', substitute: false });
    });
});
