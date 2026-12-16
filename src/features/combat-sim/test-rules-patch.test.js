/**
 * The test-server rules patch: built from a live and a test initClientData, it must turn the one into the other on
 * every covered map (sortIndex aside), never touch the live object, and refuse data it was not built against.
 * Worst failure: a patch laid silently over live data it was not diffed from.
 */

import { describe, test, expect } from 'vitest';
import {
    TEST_RULES_PATCH_FORMAT,
    applyTestRulesPatch,
    baseMapHashes,
    buildTestRulesPatch,
    costDivergentHrids,
    deepEqual,
    proveTestRulesPatch,
    stableHash,
    testRulesBaseMismatch,
    withoutSortIndex,
} from './test-rules-patch.js';
import { TEST_RULES_PATCH_JSON } from './test-rules-patch.data.js';
import { getCombatZones } from './combat-sim-adapter.js';

const MAPS = ['itemDetailMap', 'abilityDetailMap', 'actionDetailMap', 'talismanInfo', 'levelExperienceTable', 'oldMap'];

/** A live and a test copy shaped like the game's: keyed maps, a table, a test-only map, a removed entry */
function fixture() {
    const live = {
        versionTimestamp: '2026-11-28T19:47:26Z',
        gameVersion: 'v1',
        itemDetailMap: {
            '/items/sword': { hrid: '/items/sword', name: 'Sword', sortIndex: 1, stats: { attack: 10 }, legacy: true },
            '/items/shield': { hrid: '/items/shield', name: 'Shield', sortIndex: 2, stats: { armor: 5 } },
            '/items/retired': { hrid: '/items/retired', name: 'Retired', sortIndex: 3 },
            '/items/same': { hrid: '/items/same', name: 'Same', sortIndex: 4 },
        },
        abilityDetailMap: { '/abilities/poke': { hrid: '/abilities/poke', cooldown: 10 } },
        actionDetailMap: { '/actions/combat/fly': { hrid: '/actions/combat/fly', type: '/action_types/combat' } },
        levelExperienceTable: [0, 10, 30],
        oldMap: { a: 1 },
    };
    const test = {
        versionTimestamp: '2026-12-13T08:29:09Z',
        gameVersion: 'v1',
        itemDetailMap: {
            // changed stat, a dropped field, a new sortIndex
            '/items/sword': { hrid: '/items/sword', name: 'Sword', sortIndex: 7, stats: { attack: 12 } },
            // only the sortIndex moved: not a change
            '/items/shield': { hrid: '/items/shield', name: 'Shield', sortIndex: 9, stats: { armor: 5 } },
            '/items/same': { hrid: '/items/same', name: 'Same', sortIndex: 4 },
            '/items/belt': { hrid: '/items/belt', name: 'Belt', sortIndex: 5 },
        },
        abilityDetailMap: {
            '/abilities/poke': { hrid: '/abilities/poke', cooldown: 8 },
            '/abilities/dragonbreath': { hrid: '/abilities/dragonbreath', cooldown: 20 },
        },
        actionDetailMap: {
            '/actions/combat/fly': { hrid: '/actions/combat/fly', type: '/action_types/combat' },
            '/actions/combat/dragon_planet': { hrid: '/actions/combat/dragon_planet', type: '/action_types/combat' },
        },
        talismanInfo: { maxGrade: 6 },
        levelExperienceTable: [0, 10, 30, 70],
    };
    return { live, test };
}

describe('building and applying the patch', () => {
    test('apply(live, patch) equals test on every covered map, sortIndex aside', () => {
        const { live, test: testData } = fixture();
        const patch = buildTestRulesPatch(live, testData, MAPS);
        expect(proveTestRulesPatch(live, testData, patch)).toEqual([]);
        const applied = applyTestRulesPatch(live, patch);
        for (const name of MAPS) {
            expect(deepEqual(withoutSortIndex(applied[name]), withoutSortIndex(testData[name]))).toBe(true);
        }
    });

    test('the patch carries each kind of change in its own part', () => {
        const { live, test: testData } = fixture();
        const patch = buildTestRulesPatch(live, testData, MAPS);
        expect(patch.format).toBe(TEST_RULES_PATCH_FORMAT);
        const items = patch.maps.itemDetailMap;
        // A new entry whole, a changed one as its changed fields (and the dropped field), a removed key in del
        expect(items.set).toEqual({ '/items/belt': testData.itemDetailMap['/items/belt'] });
        expect(items.merge).toEqual({ '/items/sword': { set: { stats: { attack: 12 } }, unset: ['legacy'] } });
        expect(items.del).toEqual(['/items/retired']);
        // A sortIndex-only move is no change
        expect(items.merge['/items/shield']).toBeUndefined();
        // A map only the test server has is replaced whole; a table that changed too; one only live has is removed
        expect(patch.maps.talismanInfo).toEqual({ replace: { maxGrade: 6 } });
        expect(patch.maps.levelExperienceTable).toEqual({ replace: [0, 10, 30, 70] });
        expect(patch.maps.oldMap).toEqual({ remove: true });
        // An unchanged map gets no entry at all
        const unchanged = buildTestRulesPatch(live, { ...testData, actionDetailMap: live.actionDetailMap }, MAPS);
        expect(unchanged.maps.actionDetailMap).toBeUndefined();
    });

    test('apply never writes the live object, its maps or their entries', () => {
        const { live, test: testData } = fixture();
        const before = structuredClone(live);
        const patch = buildTestRulesPatch(live, testData, MAPS);
        const applied = applyTestRulesPatch(live, patch);
        expect(live).toEqual(before);
        expect(applied).not.toBe(live);
        expect(applied.itemDetailMap).not.toBe(live.itemDetailMap);
        expect(applied.itemDetailMap['/items/sword']).not.toBe(live.itemDetailMap['/items/sword']);
        // Untouched entries and maps are shared, read-only
        expect(applied.itemDetailMap['/items/same']).toBe(live.itemDetailMap['/items/same']);
        expect(applied.oldMap).toBeUndefined();
    });

    test('the zone order follows the test server: an ordered map carries a moved sortIndex, and the proof checks it', () => {
        const live = {
            actionDetailMap: {
                '/actions/combat/abyss': { hrid: '/actions/combat/abyss', sortIndex: 55 },
                '/actions/combat/den': { hrid: '/actions/combat/den', sortIndex: 56 },
            },
            itemDetailMap: { '/items/a': { hrid: '/items/a', sortIndex: 1 } },
        };
        const testData = {
            actionDetailMap: {
                '/actions/combat/abyss': { hrid: '/actions/combat/abyss', sortIndex: 55 },
                '/actions/combat/den': { hrid: '/actions/combat/den', sortIndex: 60 },
                '/actions/combat/planet': { hrid: '/actions/combat/planet', sortIndex: 59 },
            },
            itemDetailMap: { '/items/a': { hrid: '/items/a', sortIndex: 2 } },
        };
        const patch = buildTestRulesPatch(live, testData, ['actionDetailMap', 'itemDetailMap']);
        expect(patch.orderedMaps).toEqual(['actionDetailMap']);
        expect(patch.maps.actionDetailMap.merge).toEqual({ '/actions/combat/den': { set: { sortIndex: 60 } } });
        // Items still ignore a renumbering
        expect(patch.maps.itemDetailMap).toBeUndefined();
        expect(proveTestRulesPatch(live, testData, patch)).toEqual([]);
        const order = (data) =>
            Object.values(data.actionDetailMap)
                .sort((a, b) => a.sortIndex - b.sortIndex)
                .map((a) => a.hrid.split('/').pop());
        expect(order(applyTestRulesPatch(live, patch))).toEqual(['abyss', 'planet', 'den']);

        // A patch that left the order behind fails the proof
        delete patch.maps.actionDetailMap.merge;
        expect(proveTestRulesPatch(live, testData, patch)).toEqual(['actionDetailMap']);
    });

    test('the shipped patch lists the zones in test-server order: Dragon Planet before the dungeons', () => {
        // Live's own numbering (the 2026-11-28 capture), with only the fields the zone list reads
        const zone = (id, name, sortIndex, isDungeon = false) => ({
            hrid: `/actions/combat/${id}`,
            name,
            type: '/action_types/combat',
            sortIndex,
            combatZoneInfo: { isDungeon },
        });
        const live = {
            actionDetailMap: Object.fromEntries(
                [
                    zone('fly', 'Fly', 1),
                    zone('infernal_abyss', 'Infernal Abyss', 55),
                    zone('chimerical_den', 'Chimerical Den', 56, true),
                    zone('sinister_circus', 'Sinister Circus', 57, true),
                    zone('enchanted_fortress', 'Enchanted Fortress', 58, true),
                    zone('pirate_cove', 'Pirate Cove', 59, true),
                ].map((entry) => [entry.hrid, entry])
            ),
        };
        const patch = JSON.parse(TEST_RULES_PATCH_JSON);
        const overlaid = applyTestRulesPatch(live, { ...patch, maps: { actionDetailMap: patch.maps.actionDetailMap } });
        const order = getCombatZones(overlaid)
            .map((z) => z.hrid.split('/').pop())
            .filter((id) => id !== 'fly' && !id.endsWith('_dragon'));
        expect(order.slice(-7)).toEqual([
            'infernal_abyss',
            'dragon_planet',
            'chimerical_den',
            'sinister_circus',
            'enchanted_fortress',
            'pirate_cove',
            'constellation_temple',
        ]);
        expect(getCombatZones(live).map((z) => z.hrid.split('/').pop())[0]).toBe('fly');
    });

    test('the proof names a map the patch gets wrong', () => {
        const { live, test: testData } = fixture();
        const patch = buildTestRulesPatch(live, testData, MAPS);
        patch.maps.abilityDetailMap.merge['/abilities/poke'].set.cooldown = 9;
        expect(proveTestRulesPatch(live, testData, patch)).toEqual(['abilityDetailMap']);
    });

    test('the base stamp is live data: its versionTimestamp and one hash per covered map', () => {
        const { live, test: testData } = fixture();
        const patch = buildTestRulesPatch(live, testData, MAPS);
        expect(patch.base.versionTimestamp).toBe(live.versionTimestamp);
        expect(patch.target.versionTimestamp).toBe(testData.versionTimestamp);
        expect(patch.base.mapHashes).toEqual(baseMapHashes(live, MAPS));
        expect(patch.base.mapHashes.talismanInfo).toBe('absent');
    });
});

describe('stableHash', () => {
    test('key order does not change it; a value does', () => {
        expect(stableHash({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(stableHash({ b: [1, { d: 3, c: 2 }], a: 1 }));
        expect(stableHash({ a: 1 })).not.toBe(stableHash({ a: 2 }));
        expect(stableHash([1, 2])).not.toBe(stableHash([2, 1]));
    });
});

describe('refusing data the patch was not built against', () => {
    const built = () => {
        const { live, test: testData } = fixture();
        return { live, patch: buildTestRulesPatch(live, testData, MAPS) };
    };

    test('the base it was built from is accepted', () => {
        const { live, patch } = built();
        expect(testRulesBaseMismatch(structuredClone(live), patch)).toBeNull();
    });

    test('no patch (the library did not load) is refused', () => {
        expect(testRulesBaseMismatch({}, null).code).toBe('no-patch');
        expect(testRulesBaseMismatch({}, { format: 999 }).code).toBe('no-patch');
    });

    test('data that already has talismans is refused', () => {
        const { live, patch } = built();
        const refused = testRulesBaseMismatch({ ...live, talismanModifierDetailMap: {} }, patch);
        expect(refused.code).toBe('already-patched');
    });

    test('a different versionTimestamp is refused', () => {
        const { live, patch } = built();
        const refused = testRulesBaseMismatch({ ...live, versionTimestamp: '2026-12-20T00:00:00Z' }, patch);
        expect(refused.code).toBe('base-changed');
        expect(refused.message).toContain('Live data changed since this preview was built');
    });

    test('the same versionTimestamp over different maps is refused, naming the maps that moved', () => {
        const { live, patch } = built();
        const moved = structuredClone(live);
        moved.abilityDetailMap['/abilities/poke'].cooldown = 11;
        const refused = testRulesBaseMismatch(moved, patch);
        expect(refused.code).toBe('base-changed');
        expect(refused.maps).toEqual(['abilityDetailMap']);
    });
});

describe('costDivergentHrids: what costs something else on the test server', () => {
    const COST_MAPS = [
        'itemDetailMap',
        'actionDetailMap',
        'abilityDetailMap',
        'houseRoomDetailMap',
        'levelExperienceTable',
    ];
    const item = (extra = {}) => ({
        name: 'X',
        sortIndex: 1,
        equipmentDetail: { combatStats: { slashDamage: 1 } },
        ...extra,
    });
    const live = () => ({
        itemDetailMap: {
            '/items/sword': item(),
            '/items/ring': item(),
            '/items/cheese': item({ sellPrice: 5 }),
            '/items/plank': item(),
        },
        actionDetailMap: {
            '/actions/cheesesmithing/sword': {
                hrid: '/actions/cheesesmithing/sword',
                inputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                outputItems: [{ itemHrid: '/items/sword', count: 1 }],
            },
            '/actions/combat/fly': { hrid: '/actions/combat/fly', name: 'Fly' },
        },
        abilityDetailMap: { '/abilities/poke': { name: 'Poke' } },
        houseRoomDetailMap: {
            '/house_rooms/forge': { name: 'Forge', upgradeCostsMap: { 1: [{ itemHrid: '/items/cheese', count: 1 }] } },
        },
        levelExperienceTable: [0, 100],
    });
    const diverge = (change) => {
        const base = live();
        const test = structuredClone(base);
        change(test);
        return costDivergentHrids(base, applyTestRulesPatch(base, buildTestRulesPatch(base, test, COST_MAPS)));
    };

    test('nothing changed: nothing diverges', () => {
        expect(diverge(() => {})).toEqual(new Set());
    });

    test('an item only the test server has, and one whose cost-relevant fields changed', () => {
        const out = diverge((test) => {
            test.itemDetailMap['/items/taurus'] = item();
            test.itemDetailMap['/items/cheese'].sellPrice = 9;
        });
        expect(out).toEqual(new Set(['/items/taurus', '/items/cheese']));
    });

    test('a changed vendor value is not carried into what is crafted from it', () => {
        const out = diverge((test) => (test.itemDetailMap['/items/cheese'].sellPrice = 9));
        expect(out).toEqual(new Set(['/items/cheese']));
    });

    test('a stat change alone is not a cost change: the live price stands', () => {
        const out = diverge((test) => {
            test.itemDetailMap['/items/sword'].equipmentDetail.combatStats.slashDamage = 99;
            test.itemDetailMap['/items/sword'].name = 'Renamed';
        });
        expect(out).toEqual(new Set());
    });

    test('a recipe retimed or re-awarded is not a recipe whose output costs something else', () => {
        const out = diverge((test) => {
            const action = test.actionDetailMap['/actions/cheesesmithing/sword'];
            action.baseTimeCost = 1;
            action.experienceGain = { value: 9 };
            action.buffs = [{ typeHrid: '/buff_types/x' }];
            test.itemDetailMap['/items/ring'].consumableDetail = { hitpointRestore: 5 };
            test.itemDetailMap['/items/ring'].alchemyDetail = { decomposeItems: [] };
        });
        expect(out).toEqual(new Set());
    });

    test('a changed recipe puts its output in, and whatever is built from that output, to a fixed point', () => {
        const out = diverge((test) => {
            test.actionDetailMap['/actions/cheesesmithing/sword'].inputItems = [
                { itemHrid: '/items/cheese', count: 9 },
            ];
            test.actionDetailMap['/actions/cheesesmithing/ring'] = {
                hrid: '/actions/cheesesmithing/ring',
                inputItems: [{ itemHrid: '/items/sword', count: 1 }],
                outputItems: [{ itemHrid: '/items/ring', count: 1 }],
            };
        });
        expect(out.has('/items/sword')).toBe(true);
        expect(out.has('/items/ring')).toBe(true);
        expect(out.has('/items/plank')).toBe(false);
        // A combat zone's change is not a recipe
        expect(diverge((test) => (test.actionDetailMap['/actions/combat/fly'].name = 'Fly 2')).size).toBe(0);
    });

    test('a house room whose bill changed, an ability only the test server has, and a differing whole table', () => {
        const out = diverge((test) => {
            test.houseRoomDetailMap['/house_rooms/forge'].upgradeCostsMap[1][0].count = 50;
            test.abilityDetailMap['/abilities/dragonbreath'] = { name: 'Dragonbreath' };
            test.abilityDetailMap['/abilities/poke'].name = 'Poke 2';
            test.levelExperienceTable = [0, 90];
        });
        expect(out).toEqual(new Set(['/house_rooms/forge', '/abilities/dragonbreath', '*ability-levels']));
    });
});

describe('costDivergentHrids on the shipped patch', () => {
    // The patch's own merge targets stand in for the live base: every entry it changes exists there, bare
    const shipped = () => {
        const patch = JSON.parse(TEST_RULES_PATCH_JSON);
        const base = { versionTimestamp: patch.base.versionTimestamp };
        for (const map of ['itemDetailMap', 'actionDetailMap', 'abilityDetailMap']) {
            base[map] = Object.fromEntries(
                Object.keys(patch.maps[map]?.merge || {}).map((hrid) => [hrid, { hrid, name: hrid }])
            );
        }
        const divergent = costDivergentHrids(base, applyTestRulesPatch(base, patch));
        return { patch, base, divergent };
    };

    test('the gear the test server adds is unpriced; items whose stats alone changed are not', () => {
        const { patch, divergent } = shipped();
        for (const hrid of ['/items/taurus_slasher', '/items/orions_shield', '/items/taurus_horn']) {
            expect(divergent.has(hrid)).toBe(true);
        }
        const statOnly = Object.entries(patch.maps.itemDetailMap.merge)
            .filter(([, entry]) => Object.keys(entry.set || {}).every((key) => key === 'equipmentDetail'))
            .map(([hrid]) => hrid);
        expect(statOnly.length).toBeGreaterThan(100);
        // Only a piece a changed or new recipe makes may be in the set
        const made = new Set(
            Object.values(patch.maps.actionDetailMap.set || {}).flatMap((action) =>
                (action.outputItems || []).map((output) => output.itemHrid)
            )
        );
        for (const hrid of statOnly) if (!made.has(hrid)) expect(divergent.has(hrid)).toBe(false);
    });
});
