/**
 * The action panel's figures are for the loadout picked in the game's own Loadout picker.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {} },
}));

const game = vi.hoisted(() => ({ inventory: [], mode: undefined, pick: 0 }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => null,
        getItemDetails: () => null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: {} }),
        getActionDrinkSlots: () => [],
        getSkills: () => [],
        getEquipment: () => new Map(),
        getPersonalBuffFlatBoost: () => 0,
        isTaskAction: () => false,
        isBuffBeingSimulated: () => false,
        getCommunityBuffLevel: () => 0,
        characterData: {},
        on: () => () => {},
        off: () => {},
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: { get: vi.fn(async () => false), set: vi.fn() },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'loadoutSnapshot',
        getSettingValue: (key, fallback) =>
            key === 'actions_artisanMaterialMode' ? (game.mode ?? fallback) : fallback,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
    },
}));

vi.mock('../combat/scroll-simulator.js', () => ({
    default: { getScrollSetForActionType: () => new Set() },
}));

vi.mock('../../utils/artisan-bonus.js', () => ({ artisanBonusFor: ({ drinks }) => (drinks.length ? 0.5 : 0) }));
vi.mock('../../utils/action-context.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: (_type, id) => ({ equipment: new Map(), drinks: id === 7 ? ['artisan'] : [] }),
}));
vi.mock('../skilling-optimizer/skilling-setup.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutStore: () => ({ getAllSnapshots: () => [{ id: 7 }], getSnapshotById: () => ({ name: 'Smith' }) }),
}));
vi.mock('./loadout-gear-warning.js', () => ({ readPanelLoadoutChoice: () => ({ id: game.pick }) }));

const quickInputButtons = (await import('./quick-input-buttons.js')).default;

const IRON = '/items/iron_bar';
const ACTION = {
    hrid: '/actions/cheesesmithing/x',
    type: '/action_types/cheesesmithing',
    inputItems: [{ itemHrid: IRON, count: 4 }],
};

function row(itemHrid, count, enhancementLevel = 0) {
    return { itemHrid, count, enhancementLevel, itemLocationHrid: '/item_locations/inventory' };
}

describe('Max follows the picked loadout', () => {
    test('No Loadout against a saved loadout with its own tea', () => {
        game.inventory = [row(IRON, 40)];
        const panel = document.createElement('div');
        const max = () => quickInputButtons.calculateMaxValue(panel, ACTION, { itemDetailMap: {} });
        game.pick = 0;
        expect(max()).toBe(10);
        game.pick = 7;
        expect(max()).toBe(20);
    });
});
