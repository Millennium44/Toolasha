/** @vitest-environment happy-dom
 *
 * `billShortfall`: crafts and plain items in one count. The real ledger and material calculator run; only the game
 * data and storage are doubled.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
    inventory: [],
    listings: [],
    queue: [],
    ignoreQueue: false,
    gameData: null,
    saved: new Map(),
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return { myMarketListings: state.listings };
        },
        getInventory: () => [...state.inventory],
        getMarketListings: () => [...state.listings],
        getInitClientData: () => state.gameData,
        getActionDetails: (hrid) => state.gameData.actionDetailMap[hrid] || null,
        getItemDetails: (hrid) => state.gameData.itemDetailMap[hrid] || null,
        getActionDrinkSlots: () => [],
        getCurrentActions: () => state.queue,
        getCurrentCharacterId: () => 'char1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) =>
            key === 'inventoryReservations' ||
            (key === 'actions_missingMaterialsButton_ignoreQueue' && state.ignoreQueue),
        getSettingValue: (key, fallback) => fallback,
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => state.saved.get(key) ?? fallback,
        tryGet: async (key) => ({ found: state.saved.has(key), value: structuredClone(state.saved.get(key) ?? null) }),
        set: async (key, value) => {
            state.saved.set(key, structuredClone(value));
            return true;
        },
        update: async (key, mutate) => {
            const next = mutate(structuredClone(state.saved.get(key)), state.saved.has(key));
            if (next !== undefined) state.saved.set(key, structuredClone(next));
            return { written: next !== undefined, value: structuredClone(state.saved.get(key)) };
        },
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
    loadoutDrinks: () => [],
}));
vi.mock('./enhancement-display.js', () => ({
    getProtectionItemFromUI: () => null,
    getProtectFromLevelFromUI: () => 0,
    getCurrentEnhancementLevel: () => 0,
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({ initialize() {}, cleanup() {}, setPendingCalculation() {}, clearQuantity() {} }),
    findQuantityInput: () => null,
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {}, onSocketEvent: () => {} } }));

const missingMaterials = await import('./missing-materials-button.js');
const { billShortfall, craftBillShortfall } = missingMaterials;
const { reserve, _resetReservations } = await import('../../utils/inventory-reservations.js');

const TABLE = '/actions/crafting/table';
const TRANSMUTE = '/actions/alchemy/transmute';
const CATALYST = '/items/prime_catalyst';
const PLANK = '/items/plank';
const SWORD = '/items/cheese_sword';
const ORE = '/items/ore';
const COIN = '/items/coin';
const BAG = '/item_locations/inventory';

const bag = (itemHrid, count, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: BAG,
});
const hash = (itemHrid, level = 0) => `char1::${BAG}::${itemHrid}::${level}`;
const listing = (itemHrid, overrides = {}) => ({
    id: 1,
    isSell: false,
    itemHrid,
    enhancementLevel: 0,
    status: '/market_listing_status/active',
    orderQuantity: 0,
    filledQuantity: 0,
    unclaimedItemCount: 0,
    price: 100,
    ...overrides,
});
const transmute = (overrides = {}) => ({
    actionHrid: TRANSMUTE,
    hasMaxCount: true,
    maxCount: 10,
    currentCount: 4,
    ordinal: 1,
    primaryItemHash: hash(ORE),
    secondaryItemHash: hash(CATALYST),
    ...overrides,
});
const want = (itemHrid, count, extra = {}) => ({ itemHrid, count, ...extra });
const byKey = (rows) => Object.fromEntries(rows.map((row) => [`${row.itemHrid}@${row.enhancementLevel}`, row]));

beforeEach(() => {
    _resetReservations();
    state.saved.clear();
    state.inventory = [];
    state.listings = [];
    state.queue = [];
    state.ignoreQueue = false;
    state.gameData = {
        itemDetailMap: {
            [CATALYST]: { name: 'Prime Catalyst', isTradable: true },
            [PLANK]: { name: 'Plank', isTradable: true },
            [SWORD]: { name: 'Cheese Sword', isTradable: true },
            [ORE]: { name: 'Ore', isTradable: true, alchemyDetail: { bulkMultiplier: 1 } },
            [COIN]: { name: 'Coin', isTradable: false },
        },
        actionDetailMap: {
            [TABLE]: {
                type: '/action_types/crafting',
                inputItems: [
                    { itemHrid: CATALYST, count: 2 },
                    { itemHrid: PLANK, count: 4 },
                ],
                outputItems: [{ itemHrid: '/items/table', count: 1 }],
            },
            [TRANSMUTE]: { type: '/action_types/alchemy' },
        },
    };
});

describe('billShortfall', () => {
    test('a catalyst that is also a craft material, queued, part held, on order and uncollected', async () => {
        state.inventory = [bag(CATALYST, 9)];
        state.listings = [listing(CATALYST, { orderQuantity: 8, filledQuantity: 3, unclaimedItemCount: 3 })];
        state.queue = [transmute()];
        await reserve('craftingPlan:/items/bench', [{ itemHrid: CATALYST, count: 2 }]);

        const rows = byKey(
            billShortfall({ crafts: [{ actionHrid: TABLE, numActions: 5 }], items: [want(CATALYST, 7)] })
        );

        expect(rows[`${CATALYST}@0`]).toEqual({
            itemHrid: CATALYST,
            enhancementLevel: 0,
            required: 17,
            have: 9,
            reserved: 2,
            queued: 6,
            uncollected: 3,
            onOrder: 5,
            available: 4,
            missing: 8,
            isTradeable: true,
        });
        expect(rows[`${PLANK}@0`]).toMatchObject({ required: 20, missing: 20 });

        state.ignoreQueue = true;
        expect(billShortfall({ items: [want(CATALYST, 7)] })[0]).toMatchObject({
            queued: 0,
            available: 10,
            missing: 0,
        });
    });

    test('levels are separate stacks, each with its own bag, orders, uncollected units, queue and claims', async () => {
        state.inventory = [bag(SWORD, 20), bag(SWORD, 3, 5), bag(SWORD, 1, 7)];
        state.listings = [
            listing(SWORD, { enhancementLevel: 5, orderQuantity: 4, filledQuantity: 2, unclaimedItemCount: 2 }),
            listing(SWORD, {
                id: 2,
                enhancementLevel: 7,
                status: '/market_listing_status/filled',
                orderQuantity: 1,
                filledQuantity: 1,
                unclaimedItemCount: 1,
            }),
        ];
        state.queue = [transmute({ maxCount: 5, primaryItemHash: hash(SWORD, 5), secondaryItemHash: '' })];
        await reserve('craftingPlan:/items/bench', [{ itemHrid: SWORD, enhancementLevel: 7, count: 1 }]);

        const rows = byKey(
            billShortfall({
                items: [
                    want(SWORD, 6, { enhancementLevel: 5 }),
                    want(SWORD, 4, { enhancementLevel: 5 }),
                    want(SWORD, 3, { enhancementLevel: 7 }),
                    want(SWORD, 2),
                ],
            })
        );

        expect(rows[`${SWORD}@5`]).toMatchObject({
            required: 10,
            have: 3,
            queued: 1,
            available: 4,
            uncollected: 2,
            onOrder: 2,
            missing: 4,
        });
        expect(rows[`${SWORD}@7`]).toMatchObject({
            required: 3,
            have: 1,
            reserved: 1,
            available: 1,
            uncollected: 1,
            onOrder: 0,
            missing: 2,
        });
        expect(rows[`${SWORD}@0`]).toMatchObject({ required: 2, have: 20, missing: 0 });
    });

    test('a claim or a queue larger than the bag takes from uncollected copies too, at every level', async () => {
        for (const enhancementLevel of [0, 5]) {
            const missing = () => billShortfall({ items: [want(SWORD, 1, { enhancementLevel })] })[0].missing;
            const bought = { enhancementLevel, orderQuantity: 1, filledQuantity: 1, unclaimedItemCount: 1 };
            _resetReservations();
            state.queue = [];
            state.inventory = [];
            state.listings = [listing(SWORD, bought)];
            expect(missing()).toBe(0);

            await reserve('craftingPlan:/items/bench', [{ itemHrid: SWORD, enhancementLevel, count: 1 }]);
            expect(missing()).toBe(1);
            // The same purchase, collected
            state.inventory = [bag(SWORD, 1, enhancementLevel)];
            state.listings = [];
            expect(missing()).toBe(1);

            _resetReservations();
            state.saved.clear();
            state.inventory = [];
            state.listings = [listing(SWORD, bought)];
            state.queue = [transmute({ maxCount: 5, primaryItemHash: hash(SWORD, enhancementLevel) })];
            expect(missing()).toBe(1);
        }
    });

    test('fractions are summed before rounding up, once per stack', () => {
        const required = (...items) => billShortfall({ items }).map((row) => row.required);
        expect(required(want(CATALYST, 0.4), want(CATALYST, 0.4), want(CATALYST, 0.4))).toEqual([2]);
        expect(required(...Array.from({ length: 10 }, () => want(CATALYST, 0.1)))).toEqual([1]);
        expect(required(want(CATALYST, 1e-15))).toEqual([1]);
        expect(required(want(CATALYST, 2.5), want(CATALYST, 2.5, { enhancementLevel: 1 }))).toEqual([3, 3]);
    });

    test('one unknown item or unusable count or level makes the whole call null', () => {
        const good = want(CATALYST, 1);
        const bad = [
            want('/items/nope', 1),
            { count: 1 },
            null,
            ...[0, -1, NaN, Infinity, '3', undefined].map((count) => want(PLANK, count)),
            ...[-1, 1.5, '5'].map((enhancementLevel) => want(SWORD, 1, { enhancementLevel })),
        ];
        for (const item of bad) expect(billShortfall({ items: [good, item] })).toBeNull();
        expect(billShortfall({ items: good })).toBeNull();
        expect(billShortfall({ crafts: [{ actionHrid: '/actions/crafting/nope', numActions: 1 }] })).toBeNull();
    });

    test('nothing asked is an empty list, and nothing loaded is null', () => {
        expect(billShortfall({ crafts: [], items: [] })).toEqual([]);
        expect(billShortfall()).toEqual([]);
        state.gameData = null;
        expect(billShortfall({ crafts: [], items: [] })).toBeNull();
    });

    test('coins are not a row, and craftBillShortfall is the same count', () => {
        const crafts = [{ actionHrid: TABLE, numActions: 2 }];
        state.queue = [transmute()];
        expect(billShortfall({ items: [want(COIN, 500)] })).toEqual([]);
        expect(craftBillShortfall(crafts)).toEqual(billShortfall({ crafts }));
        expect(missingMaterials.default.billShortfall).toBe(billShortfall);
    });
});
