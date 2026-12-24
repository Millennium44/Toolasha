/**
 * The test-server rules patch generator: the closure check, the module it writes, and the empty module committed between test patches.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { closureGaps, collectHrids, emptyModuleSource, patchModuleSource } from './build-test-rules-patch.mjs';
import { TEST_RULES_MAPS, buildTestRulesPatch } from '../src/features/combat-sim/test-rules-patch.js';
import { TEST_RULES_ONLY_HRIDS, TEST_RULES_PATCH_JSON } from '../src/features/combat-sim/test-rules-patch.data.js';

describe('closure check', () => {
    const live = {
        itemDetailMap: { '/items/a': { hrid: '/items/a' } },
        buffTypeDetailMap: { '/buff_types/old': { name: 'Old' } },
        shopItemDetailMap: { '/shop_items/a': { itemHrid: '/items/a' } },
    };
    const testData = {
        itemDetailMap: {
            '/items/a': { hrid: '/items/a' },
            '/items/b': { hrid: '/items/b', buffs: [{ typeHrid: '/buff_types/new' }] },
        },
        buffTypeDetailMap: { '/buff_types/old': { name: 'Old' }, '/buff_types/new': { name: 'New' } },
        shopItemDetailMap: { '/shop_items/a': { itemHrid: '/items/a' }, '/shop_items/b': { itemHrid: '/items/b' } },
    };

    test('an hrid only an uncovered, changed map explains is a gap; covering that map closes it', () => {
        const narrow = buildTestRulesPatch(live, testData, ['itemDetailMap']);
        expect(closureGaps(live, testData, narrow)).toEqual([{ hrid: '/buff_types/new', map: 'buffTypeDetailMap' }]);
        const wide = buildTestRulesPatch(live, testData, ['itemDetailMap', 'buffTypeDetailMap']);
        expect(closureGaps(live, testData, wide)).toEqual([]);
    });

    test('an hrid whose map is uncovered but unchanged for it is no gap', () => {
        const patch = buildTestRulesPatch(live, testData, ['itemDetailMap', 'buffTypeDetailMap']);
        patch.maps.itemDetailMap.set['/items/b'].buffs.push({ typeHrid: '/buff_types/old' });
        expect(closureGaps(live, testData, patch)).toEqual([]);
    });

    test('hrids are read from keys and values at any depth', () => {
        expect([...collectHrids({ '/items/x': { a: ['/abilities/y', 'plain text', '/not an hrid'] } })]).toEqual([
            '/items/x',
            '/abilities/y',
        ]);
    });
});

describe('the module it writes', () => {
    test('round-trips the patch through one JSON string', async () => {
        const patch = buildTestRulesPatch({ versionTimestamp: 'a', x: {} }, { versionTimestamp: 'b', x: { k: 1 } }, [
            'x',
        ]);
        const source = patchModuleSource(patch);
        const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
        const { TEST_RULES_PATCH_JSON: json } = await import(url);
        expect(JSON.parse(json)).toEqual(patch);
    });

    test('with no test patch, the committed module is the --none one', () => {
        const committed = readFileSync(
            new URL('../src/features/combat-sim/test-rules-patch.data.js', import.meta.url),
            'utf8'
        );
        expect(committed.replace(/\r\n/g, '\n')).toBe(emptyModuleSource());
        expect(TEST_RULES_PATCH_JSON).toBe('');
        expect(TEST_RULES_ONLY_HRIDS).toEqual([]);
    });
});
