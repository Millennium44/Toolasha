/**
 * Max follows the Artisan requirement mode, like the other figures that size a run's inputs.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {} },
}));

const game = vi.hoisted(() => ({ inventory: [], mode: undefined, bonus: 0.1 }));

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
        getSetting: () => false,
        getSettingValue: (key, fallback) =>
            key === 'actions_artisanMaterialMode' ? (game.mode ?? fallback) : fallback,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
    },
}));

vi.mock('../combat/scroll-simulator.js', () => ({
    default: { getScrollSetForActionType: () => new Set() },
}));

vi.mock('../../utils/artisan-bonus.js', () => ({ artisanBonusFor: () => game.bonus }));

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

describe('Max by Artisan requirement mode', () => {
    beforeEach(() => {
        game.mode = undefined;
        game.bonus = 0.1;
        // 4 x 0.9 = 3.6 averaged, 4 whole per craft; the +3 copies never count
        game.inventory = [row(IRON, 36), row(IRON, 50, 3)];
    });

    const max = () => quickInputButtons.calculateMaxValue(null, ACTION, { itemDetailMap: {} });

    test('expected value averages the saving', () => {
        expect(max()).toBe(10);
    });

    test('worst-case rounds each craft up', () => {
        game.mode = 'worst-case';
        expect(max()).toBe(9);
    });

    test('hybrid is worst-case below 100 crafts, averaged from 100', () => {
        game.mode = 'hybrid';
        expect(max()).toBe(9);
        game.inventory = [row(IRON, 400)];
        expect(max()).toBe(111);
    });

    test('nothing in the bag is 0 in every mode', () => {
        game.inventory = [];
        for (const mode of ['expected', 'worst-case', 'hybrid']) {
            game.mode = mode;
            expect(max()).toBe(0);
        }
    });
});
