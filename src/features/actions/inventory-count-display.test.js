/**
 * @vitest-environment happy-dom
 *
 * Inventory Count Display — which item a gathering tile counts.
 */

import { describe, test, expect, vi } from 'vitest';

const tiles = vi.hoisted(() => ({ inject: null }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => [
            { itemHrid: '/items/arcane_log', itemLocationHrid: '/item_locations/inventory', count: 666 },
            { itemHrid: '/items/ancient_log', itemLocationHrid: '/item_locations/inventory', count: 42 },
        ],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, COLOR_INV_COUNT: '#0f0', onSettingChange: () => () => {} },
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    onActionTile: (callback) => {
        tiles.inject = callback;
        return () => {};
    },
    onDetailPanel: () => () => {},
    resolveActionTile: () => null,
}));

const inventoryCountDisplay = (await import('./inventory-count-display.js')).default;
inventoryCountDisplay.initialize();

/** The count drawn on a tile for an action with this drop table, or null when the tile has none */
function tileCount(dropTable) {
    const panel = document.createElement('div');
    panel.innerHTML = '<div class="SkillAction_name__x">Tree</div>';
    tiles.inject({
        panel,
        actionHrid: '/actions/woodcutting/x',
        actionDetails: { type: '/action_types/woodcutting', dropTable },
    });
    return panel.querySelector('.mwi-inv-count-tile')?.textContent ?? null;
}

describe('gathering tiles', () => {
    const arcane = { itemHrid: '/items/arcane_log', dropRate: 1 };

    test('a level 100 tile counts the new material, not the level 80 resource it also drops', () => {
        expect(tileCount([arcane, { itemHrid: '/items/ancient_log', dropRate: 0.1 }])).toBe('42');
    });

    test('a one-item tile counts that item, and a zone counts nothing', () => {
        expect(tileCount([arcane])).toBe('666');
        expect(
            tileCount([
                { itemHrid: '/items/arcane_log', dropRate: 0.3 },
                { itemHrid: '/items/ancient_log', dropRate: 0.3 },
            ])
        ).toBeNull();
    });
});
