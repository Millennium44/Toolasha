/**
 * The test-server rules patch generator: the closure check, the module it writes, and the module committed now.
 */

import { describe, test, expect } from 'vitest';
import { closureGaps, collectHrids, patchModuleSource } from './build-test-rules-patch.mjs';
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

    test('the committed patch parses, is built on live data, and covers every map the sim reads', () => {
        const patch = JSON.parse(TEST_RULES_PATCH_JSON);
        expect(patch.format).toBe(1);
        // live 2026-11-28 base; test-server 2026-12-21 target (the saved captures it was built from)
        expect(patch.base.versionTimestamp).toBe('2026-11-28T19:47:26.612140284Z');
        expect(patch.target.versionTimestamp).toBe('2026-12-21T12:50:38.806875183Z');
        expect(patch.coveredMaps).toEqual(TEST_RULES_MAPS);
        // The 2026-12-19 patch is in it: an Explorer piece with its double-progress stat, its recipe and its drop
        expect(
            patch.maps.itemDetailMap.set['/items/explorers_watch'].equipmentDetail.noncombatStats
                .skillingChallengeDoubleProgress
        ).toBe(0.02);
        expect(patch.maps.actionDetailMap.set['/actions/crafting/explorers_watch'].upgradeItemHrid).toBe(
            '/items/eye_watch'
        );
        expect(JSON.stringify(patch.maps.openableLootDropMap)).toContain('/items/explorers_compass');
        // The 2026-12-18 runes patch is in it: a rune and an orb recipe on the Reshaping Orb
        expect(patch.maps.itemDetailMap.set['/items/purity_rune']?.isTradable).toBe(true);
        expect(patch.maps.actionDetailMap.set['/actions/crafting/reforging_orb']?.upgradeItemHrid).toBe(
            '/items/reshaping_orb'
        );
        // The 2026-12-21 patch took the rune off the refinement chests and put it on each dungeon's reward table
        expect(JSON.stringify(patch.maps.openableLootDropMap)).not.toContain('/items/purity_rune');
        expect(JSON.stringify(patch.maps.actionDetailMap.merge)).toContain('/items/purity_rune');
        expect(Object.keys(patch.base.mapHashes)).toEqual(TEST_RULES_MAPS);
        // The new zones, talismans and the changed abilities are in it
        expect(patch.maps.actionDetailMap.set['/actions/combat/constellation_temple']).toBeDefined();
        expect(patch.maps.talismanModifierDetailMap.replace).toBeDefined();
        expect(Object.keys(patch.maps.abilityDetailMap.merge).length).toBeGreaterThan(0);
        // The test-only list the runner and the roster check is exactly the patch's added items, abilities, actions
        expect(TEST_RULES_ONLY_HRIDS).toEqual(
            ['itemDetailMap', 'abilityDetailMap', 'actionDetailMap']
                .flatMap((name) => Object.keys(patch.maps[name].set || {}))
                .sort()
        );
        expect(TEST_RULES_ONLY_HRIDS).toContain('/items/talisman_belt');
        expect(TEST_RULES_ONLY_HRIDS).toContain('/actions/combat/constellation_temple');
    });
});
