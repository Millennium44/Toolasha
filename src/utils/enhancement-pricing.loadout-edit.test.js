/**
 * A saved loadout edited, or another one made the default, while cached craft costs are standing.
 *
 * Costs use the teas of the loadout a skill equips and are kept under dataManager's buff state version. Nothing worn
 * moves when that loadout is saved, so the version has to be moved by the loadout store. Real store, real data manager
 * and the real `loadouts_updated` message here; only storage, prices and the socket are stand-ins.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({ handlers: new Map(), stored: null }));
vi.mock('../core/websocket.js', () => ({
    default: {
        on: (type, fn) => {
            if (!io.handlers.has(type)) io.handlers.set(type, new Set());
            io.handlers.get(type).add(fn);
        },
        off: (type, fn) => io.handlers.get(type)?.delete(fn),
        onSocketEvent: () => {},
        offSocketEvent: () => {},
    },
}));
vi.mock('../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback) => fallback,
        set: async () => true,
        getJSON: async () => io.stored,
        setJSON: async () => true,
        flushAll: async () => {},
    },
}));
vi.mock('../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_id, fallback) => fallback },
}));
vi.mock('../api/marketplace.js', () => ({ default: { on: () => {}, priceVersion: 0 } }));
vi.mock('../features/settings/custom-price-overrides.js', () => ({ getCustomPriceVersion: () => 0 }));
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: () => 'ask',
    getItemPrices: () => null,
    getItemPrice: (hrid) => (hrid === '/items/iron_ore' ? 100 : 0),
}));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutSnapshot: () => null,
    webSocketHook: () => null,
}));

import dataManager from '../core/data-manager.js';
import loadoutSnapshot from '../features/combat/loadout-snapshot.js';
import { getProductionCostDetailed } from './enhancement-pricing.js';

const TEA = '/items/artisan_tea';
const CRAFTING = '/action_types/crafting';
const itemDetailMap = {
    '/items/iron_ore': { name: 'Iron Ore' },
    '/items/iron_bar': { name: 'Iron Bar' },
    [TEA]: {
        name: 'Artisan Tea',
        consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
    },
};
const actionDetailMap = {
    '/actions/crafting/iron_bar': {
        type: CRAFTING,
        baseTimeCost: 6e9,
        inputItems: [{ itemHrid: '/items/iron_ore', count: 3 }],
        outputItems: [{ itemHrid: '/items/iron_bar', count: 1 }],
    },
};
const loadout = (name, isDefault, drinkItemHrids, extra = {}) => ({
    name,
    isDefault,
    actionTypeHrid: CRAFTING,
    wearableMap: { '/item_locations/hands': '1::/item_locations/hands::/items/gloves::0' },
    drinkItemHrids,
    foodItemHrids: [],
    ...extra,
});
/** The message the game sends after any loadout save: every loadout, whole */
const save = (characterLoadoutMap) => {
    for (const handler of io.handlers.get('loadouts_updated') || []) handler({ characterLoadoutMap }, {});
};
const cost = () => getProductionCostDetailed('/items/iron_bar').cost;
const version = () => dataManager.getBuffStateVersion();

beforeEach(async () => {
    io.stored = null;
    dataManager.initClientData = { itemDetailMap, actionDetailMap, enhancementLevelTotalBonusMultiplierTable: [0] };
    dataManager.characterItems = [{ id: 2, itemHrid: TEA, itemLocationHrid: '/item_locations/inventory', count: 5 }];
    dataManager.characterEquipment = new Map();
    dataManager.actionTypeDrinkSlotsMap = new Map();
    dataManager.buffStateVersion++;
    await loadoutSnapshot.initialize();
});
afterEach(() => loadoutSnapshot.disable());

describe('craft costs after a loadout is saved', () => {
    test('taking the tea out of the default loadout re-prices the craft', () => {
        save({ 1: loadout('Craft', true, [TEA]) });
        expect(cost()).toBeCloseTo(270, 9);

        save({ 1: loadout('Craft', true, ['', '', '']) });
        expect(cost()).toBe(300);
    });

    test('making the other loadout the default re-prices the craft', () => {
        save({ 1: loadout('Tea', true, [TEA]), 2: loadout('Plain', false, []) });
        expect(cost()).toBeCloseTo(270, 9);

        save({ 1: loadout('Tea', false, [TEA]), 2: loadout('Plain', true, []) });
        expect(cost()).toBe(300);
    });

    test('a saved copy read after the first costs were priced re-prices them', async () => {
        save({ 1: loadout('Craft', true, [TEA]) });
        const stored = structuredClone(loadoutSnapshot.snapshots);
        loadoutSnapshot.disable();
        expect(cost()).toBe(300);

        io.stored = stored;
        await loadoutSnapshot.initialize();
        expect(cost()).toBeCloseTo(270, 9);
    });

    test('each thing a loadout puts on counts once', () => {
        save({ 1: loadout('Craft', true, [TEA]) });
        const steps = [
            { wearableMap: { '/item_locations/hands': '1::/item_locations/hands::/items/other_gloves::0' } },
            { wearableMap: {} },
            { useExactEnhancement: true },
            { talismanIdMap: { '/talisman_types/a': 7 } },
            { talismanIdMap: { '/talisman_types/a': 8 } },
            { actionTypeHrid: '' },
        ];
        for (const extra of steps) {
            const before = version();
            save({ 1: loadout('Craft', true, [TEA], extra) });
            expect([extra, version()]).toEqual([extra, before + 1]);
        }
        const before = version();
        save({});
        expect(version()).toBe(before + 1);
    });

    test('the same loadouts sent again, a rename, a new order, food and abilities do not', () => {
        save({ 1: loadout('Craft', true, [TEA]), 2: loadout('Plain', false, []) });
        const before = version();

        save({ 1: loadout('Craft', true, [TEA]), 2: loadout('Plain', false, []) });
        save({ 2: loadout('Plain', false, []), 1: loadout('Craft', true, [TEA], { ordinal: 4 }) });
        save({ 1: loadout('Renamed', true, [TEA]), 2: loadout('Plain', false, []) });
        save({
            1: loadout('Renamed', true, [TEA], { foodItemHrids: ['/items/gummy'], abilityMap: { 1: '/abilities/x' } }),
            2: loadout('Plain', false, []),
        });
        // A "highest owned" item: the hash's level is not what is worn
        const hash = '1::/item_locations/hands::/items/gloves::9';
        save({
            1: loadout('Craft', true, [TEA], { wearableMap: { '/item_locations/hands': hash } }),
            2: loadout('Plain', false, []),
        });
        expect(version()).toBe(before);
    });

    test('the init message with the loadouts already held does not', async () => {
        const map = { 1: loadout('Craft', true, [TEA]) };
        save(map);
        io.stored = structuredClone(loadoutSnapshot.snapshots);
        const before = version();

        await loadoutSnapshot.characterInitializedHandler();
        expect(version()).toBe(before);
    });
});
