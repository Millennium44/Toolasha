/** @vitest-environment happy-dom
 *
 * `craftBillShortfall`: the materials tabs' count, read without opening anything. The real material calculator
 * runs, so a rule it changes changes this too.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    inventory: [],
    characterData: null,
    gameData: null,
    currentActions: [],
    switching: false,
    ignoreQueue: false,
    claims: {},
    reserved: [],
    drinks: [],
    artisanMode: null,
    wsOn: vi.fn(),
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return state.characterData;
        },
        get isCharacterSwitching() {
            return state.switching;
        },
        getInventory: () => (state.inventory ? [...state.inventory] : null),
        getMarketListings: () => [...(state.characterData?.myMarketListings || [])],
        getInitClientData: () => state.gameData,
        getActionDetails: (hrid) => state.gameData?.actionDetailMap?.[hrid] || null,
        getItemDetails: (hrid) => state.gameData?.itemDetailMap?.[hrid] || null,
        getActionDrinkSlots: () => [],
        getCurrentActions: () => state.currentActions,
        getCurrentCharacterId: () => 'char1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'actions_missingMaterialsButton_ignoreQueue' ? state.ignoreQueue : false),
        getSettingValue: (key, fallback) =>
            key === 'actions_artisanMaterialMode' && state.artisanMode ? state.artisanMode : fallback,
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: state.drinks }),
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
vi.mock('../../core/websocket.js', () => ({
    default: { on: (...args) => state.wsOn(...args), off: () => {}, onSocketEvent: () => {} },
}));
vi.mock('../../utils/inventory-reservations.js', () => {
    const others = (itemHrid, excludeOwner) =>
        Object.entries(state.claims)
            .filter(([owner]) => owner !== excludeOwner)
            .reduce((sum, [, byItem]) => sum + (byItem[itemHrid] || 0), 0);
    return {
        onReservationsChanged: () => () => {},
        INVENTORY_LOCATION: '/item_locations/inventory',
        reservedElsewhere: (itemHrid, level, { excludeOwner } = {}) => others(itemHrid, excludeOwner),
        effectiveInventory: (itemHrid, level, { excludeOwner, held } = {}) =>
            Math.max(0, held - others(itemHrid, excludeOwner)),
        shortfallNote: () => '',
        reserve: async (...args) => {
            state.reserved.push(args);
            return true;
        },
        release: async (...args) => {
            state.reserved.push(args);
            return true;
        },
    };
});

const missingMaterials = await import('./missing-materials-button.js');
const { craftBillShortfall, openCraftBill } = missingMaterials;
const { ARTISAN_MATERIAL_MODE } = await import('../../utils/artisan-material-mode.js');

const TABLE = '/actions/crafting/table';
const CHAIR = '/actions/crafting/chair';
const PLANK = '/items/plank';
const NAIL = '/items/nail';
const STOOL = '/items/stool';
const COIN = '/items/coin';

const bag = (itemHrid, count, extra = {}) => ({
    itemHrid,
    count,
    enhancementLevel: 0,
    itemLocationHrid: '/item_locations/inventory',
    ...extra,
});

const listing = (overrides = {}) => ({
    id: 900212,
    isSell: false,
    itemHrid: PLANK,
    enhancementLevel: 0,
    status: '/market_listing_status/active',
    orderQuantity: 10,
    filledQuantity: 0,
    unclaimedItemCount: 0,
    price: 100,
    ...overrides,
});

const rows = (crafts) => Object.fromEntries(craftBillShortfall(crafts).map((row) => [row.itemHrid, row]));

beforeEach(() => {
    state.gameData = {
        itemDetailMap: {
            [PLANK]: { name: 'Plank', isTradable: true },
            [NAIL]: { name: 'Nail', isTradable: true },
            [STOOL]: { name: 'Stool', isTradable: true },
            [COIN]: { name: 'Coin', isTradable: false },
        },
        actionDetailMap: {
            [TABLE]: {
                type: '/action_types/crafting',
                inputItems: [
                    { itemHrid: PLANK, count: 4 },
                    { itemHrid: NAIL, count: 2 },
                    { itemHrid: COIN, count: 50 },
                ],
            },
            [CHAIR]: {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: PLANK, count: 3 }],
                upgradeItemHrid: STOOL,
            },
        },
    };
    state.characterData = { myMarketListings: [] };
    state.inventory = [];
    state.currentActions = [];
    state.switching = false;
    state.ignoreQueue = false;
    state.claims = {};
    state.reserved = [];
    state.drinks = [];
    state.artisanMode = null;
    state.wsOn.mockClear();
    document.body.innerHTML = '';
});

afterEach(() => {
    missingMaterials.cleanup();
});

describe('craftBillShortfall', () => {
    test('sums a shared material over crafts, repeats included, and takes the stock off once', () => {
        state.inventory = [bag(PLANK, 5), bag(PLANK, 99, { enhancementLevel: 2 })];
        const out = rows([
            { actionHrid: TABLE, numActions: 2 },
            { actionHrid: CHAIR, numActions: 3 },
            { actionHrid: TABLE, numActions: 1 },
        ]);
        expect(out[PLANK]).toEqual({
            itemHrid: PLANK,
            enhancementLevel: 0,
            required: 21,
            have: 5,
            reserved: 0,
            queued: 0,
            uncollected: 0,
            onOrder: 0,
            available: 5,
            missing: 16,
            isTradeable: true,
        });
        expect(out[STOOL]).toMatchObject({ enhancementLevel: 0, required: 3, missing: 3 });
        expect(out[NAIL].required).toBe(6);
        expect(out[COIN]).toBeUndefined();
    });

    test('a partly filled order: its uncollected units are held, its unfilled units are on order', () => {
        state.inventory = [bag(PLANK, 1)];
        state.characterData = {
            myMarketListings: [
                listing({ filledQuantity: 3, unclaimedItemCount: 3 }),
                listing({ id: 2, orderQuantity: 2 }),
                listing({ id: 3, isSell: true, orderQuantity: 50 }),
                listing({
                    id: 4,
                    status: '/market_listing_status/filled',
                    orderQuantity: 4,
                    filledQuantity: 4,
                    unclaimedItemCount: 4,
                }),
            ],
        };
        expect(rows([{ actionHrid: TABLE, numActions: 5 }])[PLANK]).toMatchObject({
            required: 20,
            have: 1,
            uncollected: 7,
            available: 8,
            onOrder: 9,
            missing: 3,
        });
    });

    test('a reserved material and a queued action come off what is available', () => {
        state.inventory = [bag(PLANK, 20), bag(NAIL, 20)];
        state.claims = { 'plan:1': { [PLANK]: 6 }, missingMats: { [PLANK]: 100 } };
        state.currentActions = [{ actionHrid: TABLE, hasMaxCount: true, maxCount: 2, currentCount: 0, ordinal: 1 }];
        const out = rows([{ actionHrid: TABLE, numActions: 4 }]);
        expect(out[PLANK]).toMatchObject({ required: 16, have: 20, reserved: 6, queued: 8, available: 6, missing: 10 });
        expect(out[NAIL]).toMatchObject({ queued: 4, available: 16, missing: 0 });

        state.ignoreQueue = true;
        expect(rows([{ actionHrid: TABLE, numActions: 4 }])[PLANK]).toMatchObject({ queued: 0, available: 14 });
    });

    test('nothing missing still lists every material', () => {
        state.inventory = [bag(PLANK, 100), bag(NAIL, 100)];
        const out = craftBillShortfall([{ actionHrid: TABLE, numActions: 1 }]);
        expect(out.map((row) => [row.itemHrid, row.missing])).toEqual([
            [PLANK, 0],
            [NAIL, 0],
        ]);
    });

    test('no crafts, or none with actions, is an empty list', () => {
        expect(craftBillShortfall([])).toEqual([]);
        expect(craftBillShortfall([{ actionHrid: TABLE, numActions: 0 }])).toEqual([]);
    });

    test('not loaded, or an unknown action, is null', () => {
        const crafts = [{ actionHrid: TABLE, numActions: 1 }];
        expect(craftBillShortfall([...crafts, { actionHrid: '/actions/crafting/nope', numActions: 1 }])).toBeNull();
        state.inventory = null;
        expect(craftBillShortfall(crafts)).toBeNull();
        state.inventory = [];
        state.characterData = null;
        expect(craftBillShortfall(crafts)).toBeNull();
        state.characterData = { myMarketListings: [] };
        state.switching = true;
        expect(craftBillShortfall(crafts)).toBeNull();
        state.switching = false;
        state.gameData = null;
        expect(craftBillShortfall(crafts)).toBeNull();
    });

    test('claims nothing and listens to nothing', () => {
        expect(missingMaterials.default.craftBillShortfall).toBe(craftBillShortfall);
        craftBillShortfall([{ actionHrid: TABLE, numActions: 3 }]);
        expect(state.reserved).toEqual([]);
        expect(state.wsOn).not.toHaveBeenCalled();
        expect(document.body.innerHTML).toBe('');
    });

    test('agrees with the tabs openCraftBill draws for the same craft', async () => {
        state.inventory = [bag(PLANK, 5), bag(NAIL, 1)];
        const container = buildMarketplaceDom();
        const crafts = [{ actionHrid: TABLE, numActions: 4 }];
        const counted = rows(crafts);
        await openCraftBill(crafts);
        for (const hrid of [PLANK, NAIL]) {
            const tab = container.querySelector(`[data-item-hrid="${hrid}"]`);
            expect(Number(tab.getAttribute('data-missing-quantity'))).toBe(counted[hrid].missing);
        }
        expect(counted[PLANK].missing).toBe(11);
    });

    // 10% Artisan over two entries of one action, 3 and 2 crafts of 4 planks and 2 nails. Each entry is rounded by
    // itself: rounding the summed 5 crafts would give 18 planks in expected mode, and no tea would give 20
    test.each([
        [ARTISAN_MATERIAL_MODE.EXPECTED, 19, 10],
        [ARTISAN_MATERIAL_MODE.WORST_CASE, 20, 10],
    ])('with Artisan, %s rounding agrees with the tabs', async (mode, planks, nails) => {
        state.artisanMode = mode;
        state.drinks = [{ itemHrid: '/items/artisan_tea' }];
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        state.inventory = [bag(PLANK, 5), bag(NAIL, 1)];
        const container = buildMarketplaceDom();
        const crafts = [
            { actionHrid: TABLE, numActions: 3 },
            { actionHrid: TABLE, numActions: 2 },
        ];
        const counted = rows(crafts);
        expect(counted[PLANK]).toMatchObject({ required: planks, missing: planks - 5 });
        expect(counted[NAIL]).toMatchObject({ required: nails, missing: nails - 1 });

        await openCraftBill(crafts);
        for (const hrid of [PLANK, NAIL]) {
            const tab = container.querySelector(`[data-item-hrid="${hrid}"]`);
            expect(Number(tab.getAttribute('data-missing-quantity'))).toBe(counted[hrid].missing);
        }
    });
});

/** The real marketplace tab strip, as in missing-materials-button.order-credit.test.js */
function buildMarketplaceDom() {
    const nav = document.createElement('div');
    nav.className = 'NavigationBar_nav__3uuUl';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-label', 'navigationBar.marketplace');
    nav.appendChild(svg);
    document.body.appendChild(nav);

    const container = document.createElement('div');
    container.className = 'MuiTabs-flexContainer';
    container.setAttribute('role', 'tablist');
    for (const label of ['My Listings', 'Market Listings']) {
        const tab = document.createElement('button');
        tab.setAttribute('role', 'tab');
        tab.textContent = label;
        const badge = document.createElement('span');
        badge.className = 'TabsComponent_badge';
        tab.appendChild(badge);
        container.appendChild(tab);
    }
    document.body.appendChild(container);
    Object.defineProperty(container, 'offsetParent', { get: () => document.body, configurable: true });
    Object.defineProperty(container, 'getBoundingClientRect', { value: () => ({ width: 100 }), configurable: true });

    const root = document.createElement('div');
    root.id = 'root';
    root._reactRootContainer = {
        current: { stateNode: { handleGoToMarketplace: vi.fn() }, child: null, sibling: null },
    };
    document.body.appendChild(root);
    return container;
}
