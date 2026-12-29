/**
 * A Task Crystal is untradable and has no recipe. Net worth values it at the Task Shop tokens it costs, so a
 * held stack and the badges crafted from it are not counted as free. Rows are the game's own.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ ready: true, data: null, tokensCount: true }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key !== 'networth_includeTaskTokens' || state.tokensCount,
        getSettingValue: (key, fallback) => fallback,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.data,
        getItemDetails: (hrid) => state.data.itemDetailMap[hrid] ?? null,
        getCurrentCharacterGameMode: () => 'standard',
        getSkills: () => [],
        getEquipment: () => new Map(),
        getInventory: () => [],
        getActionDrinkSlots: () => [],
        characterData: {},
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: () => null, isLoaded: () => true, on: () => {}, off: () => {} },
}));
const calculator = vi.hoisted(() => ({
    get isInitialized() {
        return state.ready;
    },
    calculateExpectedValue: (hrid) =>
        hrid === '/items/large_treasure_chest' ? { expectedValue: 6_000_000, missingCount: 0 } : null,
}));
vi.mock('../market/expected-value-calculator.js', () => ({ default: calculator }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => calculator,
}));

const { calculateItemValueDetailed, networthBaseValue } = await import('./networth-calculator.js');

const badge = (name) => ({ name, categoryHrid: '/item_categories/equipment', isTradable: false });
state.data = {
    itemDetailMap: {
        '/items/task_crystal': { name: 'Task Crystal', categoryHrid: '/item_categories/resource', isTradable: false },
        '/items/basic_task_badge': badge('Basic Task Badge'),
        '/items/advanced_task_badge': badge('Advanced Task Badge'),
        '/items/large_treasure_chest': { name: 'Large Treasure Chest', isOpenable: true },
    },
    actionDetailMap: {
        '/actions/crafting/basic_task_badge': {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/task_crystal', count: 1 }],
            upgradeItemHrid: '',
            outputItems: [{ itemHrid: '/items/basic_task_badge', count: 1 }],
        },
        '/actions/crafting/advanced_task_badge': {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/task_crystal', count: 4 }],
            upgradeItemHrid: '/items/basic_task_badge',
            outputItems: [{ itemHrid: '/items/advanced_task_badge', count: 1 }],
        },
    },
    shopItemDetailMap: {},
    taskShopItemDetailMap: {
        '/task_shop_items/large_treasure_chest': {
            itemHrid: '/items/large_treasure_chest',
            cost: { itemHrid: '/items/task_token', count: 30 },
        },
        '/task_shop_items/task_crystal': {
            itemHrid: '/items/task_crystal',
            cost: { itemHrid: '/items/task_token', count: 50 },
        },
    },
};

// 6,000,000 a chest / 30 tokens = 200,000 a token; a crystal costs 50
const CRYSTAL = 10_000_000;

describe('net worth values Task Crystals', () => {
    beforeEach(() => {
        state.ready = true;
        state.tokensCount = true;
    });

    test('with task tokens left out, a held stack is worth 0 to net worth and the tiles, and is no floor', async () => {
        state.tokensCount = false;
        const held = await calculateItemValueDetailed({ itemHrid: '/items/task_crystal', count: 31 });
        expect(held).toEqual({ value: 0, partial: false });
        expect(networthBaseValue('/items/task_crystal', 'ask')).toEqual({ price: 0, partial: false });
        // A badge is gear, not a pile of tokens: it keeps its crafting cost
        const badge = await calculateItemValueDetailed({ itemHrid: '/items/basic_task_badge' });
        expect(badge.value).toBe(CRYSTAL);
    });

    test('a held stack counts at its token cost', async () => {
        const got = await calculateItemValueDetailed({ itemHrid: '/items/task_crystal', count: 31 });
        expect(got).toEqual({ value: 31 * CRYSTAL, partial: false });
    });

    test('an unenhanced task badge counts its crystals', async () => {
        const basic = await calculateItemValueDetailed({ itemHrid: '/items/basic_task_badge' });
        const advanced = await calculateItemValueDetailed({ itemHrid: '/items/advanced_task_badge' });
        expect(basic).toEqual({ value: CRYSTAL, partial: false });
        expect(advanced).toEqual({ value: 5 * CRYSTAL, partial: false });
    });

    test('with no token value yet the crystal is 0 and says the total is a floor', async () => {
        state.ready = false;
        const got = await calculateItemValueDetailed({ itemHrid: '/items/task_crystal', count: 2 });
        expect(got).toEqual({ value: 0, partial: true });
    });
});
