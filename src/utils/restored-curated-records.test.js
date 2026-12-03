/**
 * A restored goal, watchlist row or layout outlives the tombstone the gist still carries for it.
 *
 * Folded through the real registered merges: the failure is the next push's fold deleting what the player just
 * restored, so that fold is what is asserted.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'c1', getCurrentCharacterGameMode: () => 'standard', on() {}, off() {} },
}));
vi.mock('../core/storage.js', () => ({ default: {} }));

const { mergeForKey } = await import('./sync-merge-registry.js');
await import('../features/planner/goal-planner-store.js');
await import('./watchlist.js');
await import('../features/ui/overlay-layouts.js');
const { isRestampedRecordKey, restampRestoredRecord } = await import('./restored-curated-records.js');

const NOW = 2_000_000;
const fold = (key) => mergeForKey('settings', key).merge;

describe('a restored goal list', () => {
    const key = 'goalPlannerGoals_c1';
    const goal = (id, createdAt) => ({ id, type: 'gold', amount: 1, createdAt });
    const backup = [goal('a', 1000), goal('b', 1100), goal('c', 1200)];
    const gist = [goal('a', 1000), goal('c', 1200), { id: 'b', removedAt: 1500 }];
    const live = (list) => list.filter((element) => element.type).map((element) => element.id);

    test('without the stamp, the gist’s tombstone takes the restored goal out again', () => {
        expect(live(fold(key)(backup, gist))).toEqual(['a', 'c']);
    });

    test('stamped, it stands in either fold order', () => {
        const restored = restampRestoredRecord(key, backup, NOW);

        expect(live(fold(key)(restored, gist))).toEqual(['a', 'b', 'c']);
        expect(live(fold(key)(gist, restored))).toEqual(['a', 'b', 'c']);
    });

    test('past a tombstone the backup itself holds, when this clock is behind the one that wrote it', () => {
        const restored = restampRestoredRecord(key, [goal('a', 1), { id: 'x', removedAt: NOW + 50 }], NOW);
        expect(restored[0].createdAt).toBe(NOW + 51);
        expect(restored[1]).toEqual({ id: 'x', removedAt: NOW + 50 });
    });

    test('keeps the backup’s own order, which the planner spends gold and time down, not an order by id', () => {
        // Ids are `goal-<type>-<time>-<n>`, so goals sharing one stamp sort grouped by type
        const made = [
            { id: 'goal-skill-100-1', type: 'skill', skillHrid: '/skills/milking', targetLevel: 50, createdAt: 100 },
            { id: 'goal-gold-300-2', type: 'gold', amount: 5, createdAt: 300 },
            {
                id: 'goal-house-200-3',
                type: 'house',
                roomHrid: '/house_rooms/dairy_barn',
                targetLevel: 2,
                createdAt: 200,
            },
        ];
        const restored = restampRestoredRecord(key, made, NOW);
        const order = (list) => list.map((element) => element.id);

        expect(order(fold(key)(restored, restored))).toEqual([
            'goal-skill-100-1',
            'goal-house-200-3',
            'goal-gold-300-2',
        ]);
        expect(order(fold(key)(gist, restored).filter((element) => element.id.startsWith('goal-')))).toEqual([
            'goal-skill-100-1',
            'goal-house-200-3',
            'goal-gold-300-2',
        ]);
        expect(Math.min(...restored.map((goal) => goal.createdAt))).toBeGreaterThanOrEqual(NOW);
    });

    test('a removal made after the restore still takes it', () => {
        const restored = restampRestoredRecord(key, backup, NOW);
        const removedLater = [goal('a', 1000), goal('c', 1200), { id: 'b', removedAt: NOW + 1_000 }];
        expect(live(fold(key)(restored, removedLater))).toEqual(['a', 'c']);
    });
});

describe('a restored watchlist', () => {
    const key = 'watchlist_c1';
    const backup = {
        entries: [
            { hrid: '/items/cheese', name: 'Cheese', source: null },
            { hrid: '/items/sword', name: 'Sword +5', source: null, enhancementLevel: 5, addedAt: 900 },
            { hrid: '/items/hat', name: 'Hat', source: 'zones:rat' },
        ],
        zones: { rat: true },
        chests: {},
    };
    const gist = {
        entries: [],
        zones: {},
        chests: {},
        removed: { '/items/cheese': 1500, '/items/sword::5': 1500, '/items/hat': 1500, 'zones:rat': 1500 },
    };

    test('without the stamp, the gist’s tombstones empty it again', () => {
        const merged = fold(key)(backup, gist);
        expect(merged.entries).toEqual([]);
        expect(merged.zones).toEqual({});
    });

    test('stamped, every row and tick stands in either fold order', () => {
        const restored = restampRestoredRecord(key, backup, NOW);
        for (const merged of [fold(key)(restored, gist), fold(key)(gist, restored)]) {
            expect(merged.entries).toHaveLength(3);
            expect(Object.keys(merged.zones)).toEqual(['rat']);
            expect(merged.removed).toBeUndefined();
        }
    });
});

describe('a restored layout map', () => {
    const key = 'overlayLayouts';
    const backup = { Combat: { savedAt: 1000, file: { tag: 'c' } }, Market: { file: { tag: 'm' } } };
    const gist = { Combat: { removedAt: 1500 }, Market: { removedAt: 1500 } };

    test('without the stamp the gist’s tombstones delete it again; stamped, it stands', () => {
        expect(Object.keys(fold(key)(backup, gist)).filter((name) => fold(key)(backup, gist)[name].file)).toEqual([]);

        const restored = restampRestoredRecord(key, backup, NOW);
        for (const merged of [fold(key)(restored, gist), fold(key)(gist, restored)]) {
            expect(merged.Combat.file.tag).toBe('c');
            expect(merged.Market.file.tag).toBe('m');
        }
    });
});

describe('which keys and values it touches', () => {
    test('the three records only, scoped or bare', () => {
        for (const key of ['goalPlannerGoals', 'goalPlannerGoals_c1', 'watchlist', 'watchlist_c1', 'overlayLayouts']) {
            expect(isRestampedRecordKey(key)).toBe(true);
        }
        for (const key of [
            'watchlistPanel',
            'goalPlannerSnapshot_c1',
            'overlayLayoutsX',
            'inventoryTabs_config',
            null,
        ]) {
            expect(isRestampedRecordKey(key)).toBe(false);
        }
    });

    test('another key, a value of the wrong shape, or unparseable text comes back as it was', () => {
        const other = { entries: [{ hrid: '/items/a' }] };
        expect(restampRestoredRecord('watchlistPanel', other, NOW)).toBe(other);
        expect(restampRestoredRecord('goalPlannerGoals_c1', { not: 'a list' }, NOW)).toEqual({ not: 'a list' });
        expect(restampRestoredRecord('overlayLayouts', '{broken', NOW)).toBe('{broken');
    });

    test('a JSON string comes back as a string, stamped', () => {
        const text = JSON.stringify([{ id: 'a', type: 'gold', amount: 1, createdAt: 5 }]);
        const out = restampRestoredRecord('goalPlannerGoals_c1', text, NOW);
        expect(typeof out).toBe('string');
        expect(JSON.parse(out)[0].createdAt).toBe(NOW);
    });
});
