/**
 * @vitest-environment happy-dom
 *
 * Real Watch, advisor, recursive planner, eligibility and shopping calculations.
 * Recipes and prices are synthetic fixtures in the game's documented shapes.
 * Deterministic market/character and enhancement doubles are not live-game proof.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    inventory: [],
    equipment: new Map(),
    details: {},
    prices: {},
    actions: {},
    shops: {},
    artisan: 0,
    skills: [],
    drinks: [],
    // What `networthHistory.recentSeries` hands back — empty by default, so
    // tests that are not about the fallback see the same "nothing measured"
    // behaviour they did before it existed
    networthSeries: () => [],
    // What the tile's `version()` subscribes to, so a test can fire a price
    // update or a game event the way the real feeds would
    priceListeners: [],
    gameListeners: {},
    // Everything the module has written back, so a test about a setting
    // surviving a reload can look at what would actually be reloaded rather
    // than at the module's own memory of it
    writes: [],
    // What is already in storage for this character, for a test about what a
    // record written by an older build turns into when it is read back. Null —
    // nothing stored — for every other test, which is what they assume.
    stored: null,
    // The character's abilities, which is where an ability goal's progress
    // comes from
    abilities: [],
    abilityDetails: {},
    // Books are priced through marketAPI rather than through the item price
    // helper, as the sim's own ability costing is
    bookPrices: {},
    levelXp: [],
    // The character's house rooms, which is where a room goal's progress comes
    // from, and the game's own build costs, which is where its price does
    houseRooms: new Map(),
    houseDetails: {},
    // Every marketplace the panel's links opened, so a test can prove a row
    // about a +12 opens the +12 order book rather than the base item's
    navigations: [],
    // The override store's own counter, which the tile's version() reads
    customVersion: 0,
    // The profit pricing mode the mocked config answers with
    profitMode: 'conservative',
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => game.inventory,
        getCurrentActions: () => game.queue,
        isItemLocked: (hrid, level) => Boolean(game.locked?.has(`${hrid}:${level}`)),
        getSkills: () => game.skills,
        getActionDrinkSlots: () => game.drinks,
        getEquipment: () => game.equipment,
        getItemDetails: (hrid) => game.details[hrid],
        getActionDetails: (hrid) => game.actions[hrid],
        getMarketListings: () => game.listings || [],
        getLearnedAbilities: () => game.abilities,
        getHouseRooms: () => game.houseRooms,
        // The picker builds its list from the whole item map, which is the same
        // fixture the per-item lookups read
        getInitClientData: () => ({
            itemDetailMap: game.details,
            actionDetailMap: game.actions,
            abilityDetailMap: game.abilityDetails,
            houseRoomDetailMap: game.houseDetails,
            levelExperienceTable: game.levelXp,
            ...game.shops,
        }),
        // Gear targets are one character's, so the module keys on the character
        // and listens for the switch
        getCurrentCharacterId: () => game.who || 'char1',
        getCurrentCharacterGameMode: () => game.gameMode || 'standard',
        getGuildBuildingLevel: () => 0,
        getBuffStateVersion: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getCommunityBuffLevel: () => 0,
        characterData: { characterAbilities: [] },
        on: (event, handler) => {
            (game.gameListeners[event] ||= []).push(handler);
        },
        off: () => {},
    },
}));
// A real registry, not a stub, so a test can prove cleanup() actually
// unregisters what initialize() registered rather than only that neither call
// throws
const settingChangeCallbacks = vi.hoisted(() => ({}));
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key) =>
            key === 'actionPanel_craftingPlanGoldPerHour'
                ? game.goldRate || 0
                : key === 'inventoryReservations'
                  ? game.holding === true
                  : false,
        setSetting: (key, value) => {
            if (key === 'inventoryReservations') game.holding = value;
            for (const callback of settingChangeCallbacks[key] || []) callback(value);
        },
        isFeatureEnabled: () => false,
        onSettingChange: (key, callback) => {
            (settingChangeCallbacks[key] ||= []).push(callback);
        },
        offSettingChange: (key, callback) => {
            if (!settingChangeCallbacks[key]) return;
            settingChangeCallbacks[key] = settingChangeCallbacks[key].filter((cb) => cb !== callback);
        },
        getSettingValue: (key, fallback) =>
            key === 'upgradeAdvisor_compareRoutes'
                ? (() => {
                      if (game.compareRoutesThrows) throw new Error('settings unreadable');
                      return game.compareRoutes;
                  })()
                : key === 'profitCalc_patientTickBuy' || key === 'profitCalc_patientTickSell'
                  ? game.patientTick?.[key] === true
                  : key === 'profitCalc_pricingMode'
                    ? game.profitMode
                    : key === 'equipmentWatch_routePreference'
                      ? (game.routePreference ?? 'auto')
                      : (fallback ?? 'full'),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        db: {},
        ready: Promise.resolve(true),
        getJSON: async () => null,
        setJSON: async () => {},
        get: async (_k, _s, fallback = null) => fallback,
        // `game.disk` keeps what was written, and folds a write against it as the real store does
        tryGet: async (key) => {
            const value = game.disk ? game.disk.get(key) : game.stored;
            return value ? { found: true, value: structuredClone(value) } : { found: false, value: null };
        },
        set: async (key, value, _store, _immediate, options = {}) => {
            game.writes.push({ key, value });
            // Refused now, and put back in the queue by the store: it lands when `game.land` is called
            if (game.refuse && key.startsWith('equipmentSavings')) {
                game.land = () => {
                    game.disk.set(key, structuredClone(options.fold(structuredClone(game.disk.get(key)), value)));
                    options.onLanded();
                };
                return false;
            }
            const next = options.fold && game.disk ? options.fold(structuredClone(game.disk.get(key)), value) : value;
            game.disk?.set(key, structuredClone(next ?? value));
            return true;
        },
        update: async (key, mutate) => {
            const next = mutate(structuredClone(game.disk?.get(key)), Boolean(game.disk?.has(key)));
            if (next === undefined) return { written: false, value: structuredClone(game.disk?.get(key)) };
            game.writes.push({ key, value: next });
            game.disk?.set(key, structuredClone(next));
            return { written: true, value: structuredClone(next) };
        },
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: () => {},
    saveGeometry: () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
    // Called from a deferred callback, so only a test that waits past it sees
    // the panel complain that the mock is missing it
    clampPanelToViewport: () => {},
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: (itemHrid, enhancementLevel = 0) => game.navigations.push({ itemHrid, enhancementLevel }),
}));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getShopCoinCost: () => 0,
    getItemHridFromName: () => null,
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: (hrid, level = 0, side = 'sell') => game.custom?.[`${hrid}:${level}:${side}`] ?? null,
    getCustomPriceVersion: () => game.customVersion,
}));
// Kept rather than discarded, so the tile's own `version()` — which is what
// spares the overlay this module's whole render sixty times a minute — can be
// tested against the same fixtures the arithmetic is
const rowsByKey = vi.hoisted(() => new Map());
vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (definition) => rowsByKey.set(definition.key, definition),
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getDataAge: () => 60_000,
        fetch: async () => {},
        // The book price, which is what an ability level is actually bought with
        getPrice: (hrid) => game.bookPrices[hrid] || null,
        // The tile's `version()` treats a new price feed as a new tile
        on: (handler) => game.priceListeners.push(handler),
    },
}));
vi.mock('../networth/networth-history.js', () => ({
    default: { recentSeries: (hours) => game.networthSeries(hours) },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: (_context, side = 'sell') => {
        const mode = game.profitMode;
        if (mode === 'hybrid') return 'ask';
        if (mode === 'patientBuy') return 'bid';
        if (mode === 'optimistic') return side === 'buy' ? 'bid' : 'ask';
        return side === 'buy' ? 'ask' : 'bid';
    },
    // The profit resolver's book read, at the level asked and on the side asked, as the game's resolver
    // reads it: a one-sided quote fills the other side
    getItemPriceInfo: (hrid, { enhancementLevel = 0, mode, side = 'sell' } = {}) => {
        const quote = game.prices[`${hrid}:${enhancementLevel}`];
        const wanted = mode || (side === 'buy' ? (game.profitMode === 'patientBuy' ? 'bid' : 'ask') : 'bid');
        const other = wanted === 'ask' ? 'bid' : 'ask';
        const price = quote?.[wanted] > 0 ? quote[wanted] : quote?.[other] > 0 ? quote[other] : null;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
    getItemPrices: (hrid, level = 0) => game.prices[`${hrid}:${level}`] || null,
    // The shared pricing rules fall back to a production cost when a book has
    // neither side, and that walk prices the recipe's inputs through here
    getItemPrice: (hrid, { mode = 'ask' } = {}) => game.prices[`${hrid}:0`]?.[mode] || 0,
    isPriceEstimated: (hrid) => game.prices[`${hrid}:0`]?.askEstimated === true,
}));
// The real one resolves a loadout and parses teas; what this file cares about
// is that the saving reaches the recipe, whatever produced it
vi.mock('../../utils/material-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateArtisanBonus: () => game.artisan,
}));

// The card resolves its bench through the shared resolver now, rather than reaching for
// `getAutoDetectedParams` itself. This suite is about the card's arithmetic and its rendering,
// not about which bench gets picked — that lives in enhancement-params-parity.test.js — so the
// resolver is routed back to the bench this file already injects through window.Toolasha, and
// still answers undefined when nothing is loaded, the way the bundle bridge did.
vi.mock('../enhancement/enhancement-params-source.js', async (importOriginal) => ({
    ...(await importOriginal()),
    enhancementParamsFor: () => window.Toolasha?.Utils?.enhancementConfig?.getAutoDetectedParams?.(),
}));

// A protection quote that a recipe input nobody prices has made a floor carries `partial`. The pricing
// helper reports it from its own pass; here a test sets it directly on the quote the card receives.
const protectionQuote = vi.hoisted(() => ({ partial: false }));
vi.mock('../../utils/enhancement-input-pricing.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        getCheapestProtectionPrice: (...args) => {
            const quote = actual.getCheapestProtectionPrice(...args);
            return protectionQuote.partial ? { ...quote, partial: true } : quote;
        },
    };
});

const {
    costFigureTitle,
    equipmentSavingsPanel,
    watchTarget,
    watchedTargets,
    setRoutePin,
    setNoSell,
    resetEquipmentSavings,
    savingsTargets,
    savingsLoadedFor,
    unwatchTarget,
} = await import('./equipment-savings-row.js');

beforeEach(() => {
    game.skills = [];
    game.queue = [];
    game.drinks = [];
    game.customVersion = 0;
    game.custom = {};
    game.profitMode = 'conservative';
    game.routePreference = 'auto';
    game.inventory = [
        { itemHrid: '/items/coin', itemLocationHrid: '/item_locations/inventory', count: 60_000_000 },
        // Coins turn up under more than one location; only the inventory one is
        // money you can spend
        { itemHrid: '/items/coin', itemLocationHrid: '/item_locations/market_listing', count: 51_000_000_000_000 },
    ];
    game.actions = {
        // An upgrade: shards plus the spear you already hold
        '/actions/refine': {
            outputItems: [{ itemHrid: '/items/refined_spear', count: 1 }],
            inputItems: [{ itemHrid: '/items/shard', count: 30 }],
            upgradeItemHrid: '/items/plain_spear',
        },
    };
    game.details = {
        '/items/refined_spear': { name: 'Refined Spear', equipmentDetail: { type: '/equipment_types/main_hand' } },
        '/items/plain_spear': { name: 'Plain Spear', equipmentDetail: { type: '/equipment_types/main_hand' } },
        '/items/shard': { name: 'Shard' },
        '/items/cheese_sword': { name: 'Cheese Sword', equipmentDetail: { type: '/equipment_types/main_hand' } },
        '/items/holy_sword': { name: 'Holy Sword', equipmentDetail: { type: '/equipment_types/main_hand' } },
        '/items/rough_boots': { name: 'Rough Boots', equipmentDetail: { type: '/equipment_types/feet' } },
        '/items/cheese': { name: 'Cheese' },
    };
    // Keyed by item LOCATION, which is not the same string as the equipment type
    game.equipment = new Map([['/item_locations/main_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 0 }]]);
    game.prices = {
        '/items/holy_sword:0': { ask: 100_000_000, bid: 90_000_000 },
        '/items/cheese_sword:0': { ask: 45_000_000, bid: 40_000_000 },
        '/items/rough_boots:0': { ask: 5_000_000, bid: 4_000_000 },
        '/items/refined_spear:0': { ask: 900_000_000, bid: 800_000_000 },
        '/items/plain_spear:0': { ask: 300_000_000, bid: 250_000_000 },
        '/items/shard:0': { ask: 1_000_000, bid: 900_000 },
    };
    game.shops = {};
    game.artisan = 0;
    game.networthSeries = () => [];
    game.writes = [];
    game.stored = null;
    // One learned ability at Lv40 with the experience of exactly that level, and
    // an experience table where every level is a round million
    game.abilities = [{ abilityHrid: '/abilities/fierce_aura', level: 40, experience: 40_000_000 }];
    game.abilityDetails = {
        '/abilities/fierce_aura': { name: 'Fierce Aura' },
        '/abilities/toxic_pollen': { name: 'Toxic Pollen' },
    };
    game.levelXp = Array.from({ length: 101 }, (_, level) => level * 1_000_000);
    game.bookPrices = { '/items/fierce_aura': { ask: 12_000, bid: 8_000 } };
    // A room part-built, one at the cap the game stops at, and one never started
    game.houseRooms = new Map([
        ['/house_rooms/mystical_study', { houseRoomHrid: '/house_rooms/mystical_study', level: 3 }],
        ['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 8 }],
    ]);
    game.houseDetails = {
        // Lv4 is 10M of coins and 10 lumber, Lv5 is 20M and 40 lumber, so
        // 3 → 5 is 80M with lumber asking a million
        '/house_rooms/mystical_study': {
            name: 'Mystical Study',
            upgradeCostsMap: {
                4: [
                    { itemHrid: '/items/coin', count: 10_000_000 },
                    { itemHrid: '/items/lumber', count: 10 },
                ],
                5: [
                    { itemHrid: '/items/coin', count: 20_000_000 },
                    { itemHrid: '/items/lumber', count: 40 },
                ],
            },
        },
        '/house_rooms/dojo': { name: 'Dojo', upgradeCostsMap: { 4: [{ itemHrid: '/items/coin', count: 1 }] } },
        '/house_rooms/gym': {
            name: 'Gym',
            upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: 1_000_000 }] },
        },
    };
    game.prices['/items/lumber:0'] = { ask: 1_000_000, bid: 900_000 };
    game.navigations = [];
    resetEquipmentSavings();
});

afterEach(() => {
    equipmentSavingsPanel.hide();
    resetEquipmentSavings();
});

const text = () => equipmentSavingsPanel.panel.textContent;
const FAILED = 'could not be drawn';

// Integration harness: real Watch, advisor, recursive planner, tea parser, eligibility,
// accounting and route selection. Recipe topology/counts and prices are synthetic.
vi.mock('../../utils/action-context.js', () => ({
    withSharedActionContexts: (fn) => fn(),
    resolveActionContext: () => ({ equipment: game.equipment, drinks: game.drinks }),
    resolveLoadoutContext: () => ({ equipment: game.equipment, drinks: game.drinks }),
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 0,
    applyGuildBuffLevel: () => [],
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('../../utils/item-navigation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    navigateToAction: (actionHrid) => {
        game.actionOpens?.push(actionHrid);
        return true;
    },
    navigateToEnhanceItem: (hash) => {
        game.enhanceOpens.push(hash);
        return true;
    },
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({ default: {} }));
vi.mock('../combat-sim/labyrinth-level-finder.js', () => ({
    findMaxLabyrinthLevel: vi.fn(),
    defaultThreshold: () => 0.7,
}));
vi.mock('../../utils/tester-shop.js', () => ({ testerShopEnabled: () => false, testerGearPrice: () => null }));
vi.mock('../combat-sim/direct-enhancement-cost.js', () => ({
    calculateDirectEnhancementCost: (_hrid, from, to) =>
        from < to ? (game.enhanceStep ? (to - from) * game.enhanceStep : game.enhanceCost) : 0,
    enhancementSweepParams: () => ({ teas: { blessed: false }, blessedTeaBonus: 0 }),
}));
vi.mock('../combat-sim/skilling-sim-helpers.js', () => ({ buildOverridesForSkill: vi.fn() }));
const { computeBestCraftingPlan, planListCrafts } = await import('../crafting-plan/crafting-plan-calculator.js');
const { explainUpgradeCost, calculateUpgradeCost, explainLabCandidateCost, priceMergedAcquisition } =
    await import('../combat-sim/upgrade-advisor.js');
const upgradeAdvisorModule = await import('../combat-sim/upgrade-advisor.js');
const { actionStartEligibility } = await import('../../utils/craft-start-eligibility.js');
const { calculateMaterialRequirements } = await vi.importActual('../../utils/material-calculator.js');
const { allReservations, reservedElsewhere, _resetReservations } =
    await import('../../utils/inventory-reservations.js');
const M = 1_000_000;
const TARGET = '/items/refined_spear';
const BASE = '/items/plain_spear';
const SHARD = '/items/shard';
const RAW = '/items/raw_shard';
const candidate = () => ({
    type: 'equipment',
    upgradeHrid: TARGET,
    upgradeLevel: 13,
    removedItems: [],
    ...game.candidateOverrides,
});
const data = () => ({ itemDetailMap: game.details, actionDetailMap: game.actions });
const comparison = () => explainUpgradeCost(candidate(), data()).acquisitionComparison;
const watch = () => watchedTargets()[0];
const craft = (value) => value.routes.find((row) => row.id === 'craft');
const plan = (hrid, count = 1, variant = 'current', respect = true) =>
    computeBestCraftingPlan(
        hrid,
        count,
        'conservative',
        new Set(),
        new Map(),
        0,
        undefined,
        false,
        false,
        0,
        false,
        false,
        undefined,
        variant,
        respect
    );
function initializeRoutes() {
    game.compareRoutes = true;
    game.candidateOverrides = {};
    game.equipment = new Map();
    game.inventory = [
        { itemHrid: BASE, enhancementLevel: 12, count: 3, itemLocationHrid: '/item_locations/inventory' },
    ];
    game.skills = [
        { skillHrid: '/skills/cheesesmithing', level: 100 },
        { skillHrid: '/skills/crafting', level: 65 },
    ];
    game.actions = {
        '/actions/refine': {
            hrid: '/actions/refine',
            name: 'Audit refined spear',
            type: '/action_types/cheesesmithing',
            levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 60 },
            retainAllEnhancement: true,
            upgradeItemHrid: BASE,
            inputItems: [{ itemHrid: SHARD, count: 20 }],
            outputItems: [{ itemHrid: TARGET, count: 1 }],
        },
        '/actions/shard': {
            hrid: '/actions/shard',
            name: 'Audit shard',
            type: '/action_types/crafting',
            levelRequirement: { skillHrid: '/skills/crafting', level: 90 },
            inputItems: [{ itemHrid: RAW, count: 2 }],
            outputItems: [{ itemHrid: SHARD, count: 1 }],
        },
    };
    game.details[BASE].isTradable = game.details[TARGET].isTradable = game.details[SHARD].isTradable = true;
    game.details[BASE].itemLevel = 90;
    game.details[BASE].enhancementCosts = [{ itemHrid: SHARD, count: 1 }];
    game.details[RAW] = { name: 'Audit raw shard', isTradable: true };
    game.prices = {
        [BASE + ':0']: { ask: 300 * M, bid: 250 * M },
        [BASE + ':12']: { ask: 120 * M, bid: 104166667 },
        [BASE + ':13']: { ask: 150 * M, bid: 130 * M },
        [TARGET + ':13']: { ask: 180 * M, bid: 170 * M },
        [SHARD + ':0']: { ask: M, bid: M },
        [RAW + ':0']: { ask: 100000, bid: 100000 },
    };
    game.enhanceCost = 80 * M;
    game.bills = [];
    window.Toolasha = {
        Utils: {
            enhancementCalculator: { calculateEnhancement: () => ({ attempts: 80, protectionCount: 0 }) },
            enhancementConfig: { getAutoDetectedParams: () => ({ enhancingLevel: 100, toolBonus: 10 }) },
        },
        Actions: {
            craftingPlanCalculator: { planListCrafts },
            missingMaterialsButton: { openMissingMaterials: (...args) => game.bills.push(args) },
        },
    };
    watchTarget(TARGET, 13);
}
function artisan() {
    game.artisan = 0.1;
    game.details['/items/artisan_tea'] = {
        consumableDetail: {
            buffs: [
                { typeHrid: '/buff_types/action_level', flatBoost: 6 },
                { typeHrid: '/buff_types/artisan', flatBoost: 0.1 },
            ],
        },
    };
    for (const skill of ['cheesesmithing', 'crafting'])
        game.details['/items/ultra_' + skill + '_tea'] = {
            name: 'Ultra ' + skill + ' Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/' + skill + '_level', flatBoost: 8 }] },
        };
    game.drinks = [{ itemHrid: '/items/artisan_tea' }];
    game.details['/items/pouch'] = { equipmentDetail: { combatStats: { drinkSlots: 2 } } };
    game.equipment.set('/item_locations/pouch', { itemHrid: '/items/pouch', enhancementLevel: 0 });
}
async function clickBill() {
    equipmentSavingsPanel.show();
    expect(text()).not.toContain(FAILED);
    [...equipmentSavingsPanel.panel.querySelectorAll('button')]
        .find((el) => /^(Missing Mats Marketplace|Next: buy )/.test(el.textContent))
        .click();
    await vi.waitFor(() => expect(game.bills).toHaveLength(1));
    return game.bills[0];
}
describe('integrated acquisition routes', () => {
    beforeEach(initializeRoutes);
    afterEach(() => delete window.Toolasha);
    test('purchases a blocked intermediate with a real recursive planner, retains owned base and buys cheaper real-cost +13', async () => {
        expect(actionStartEligibility(game.actions['/actions/refine']).status).toBe('available');
        expect(actionStartEligibility(game.actions['/actions/shard']).status).toBe('blocked');
        expect(plan(SHARD, 20)).toMatchObject({ strategy: 'buy', totalCost: 20 * M });
        expect(plan(SHARD, 20, 'current', false)).toMatchObject({ strategy: 'craft', totalCost: 4 * M });
        expect(watch()).toMatchObject({ route: 'craft', cost: 170 * M, realCost: 170 * M, upgradeBaseLevel: 13 });
        expect(comparison()).toMatchObject({ route: 'craft', cash: 170 * M, real: 170 * M });
        expect(craft(comparison())).toMatchObject({
            upgradeBaseLevel: 13,
            consumed: [],
            eligibility: { status: 'available' },
            materialBill: [
                { itemHrid: SHARD, enhancementLevel: 0, count: 20 },
                { itemHrid: BASE, enhancementLevel: 13, count: 1 },
            ],
        });
        expect(await clickBill()).toEqual([
            '/actions/refine',
            1,
            {
                upgradeItemLevel: 13,
                claimedBy: [`equipmentWatch:${TARGET}::13`],
                upgradeBaseAcquisition: { kind: 'buy', itemHrid: BASE, startLevel: 13, targetLevel: 13 },
            },
        ]);
    });
    test('owned alternative wins when its sale is low; cash differs from real and inventory stays intact', () => {
        game.prices[BASE + ':12'].bid = 10 * M;
        expect(watch()).toMatchObject({ route: 'craft', cost: 100 * M, realCost: 109.6 * M, upgradeBaseLevel: 0 });
        expect(comparison()).toMatchObject({ route: 'craft', cash: 100 * M, real: 109.6 * M });
        expect(craft(comparison()).consumed).toHaveLength(1);
        expect(game.inventory[0].count).toBe(3);
    });
    test('unknown owned sale is not free, but known cash survives an explicit Watch pin', () => {
        delete game.prices[BASE + ':12'];
        delete game.prices[BASE + ':13'];
        delete game.prices[BASE + ':0'];
        expect(comparison()).toMatchObject({ route: 'buy', cash: 180 * M });
        expect(craft(comparison())).toMatchObject({ cash: 100 * M, real: null });
        setRoutePin(TARGET, 13, 'craft');
        expect(watch()).toMatchObject({ route: 'craft', cost: 100 * M, realCost: null, pin: 'craft' });
    });
    test('blocked root never wins Auto/Prefer; pinned Watch keeps hypothetical cash', () => {
        game.skills[0].level = 65;
        artisan();
        expect(comparison().route).toBe('buy');
        expect(watch().route).toBe('buy');
        game.routePreference = 'craft';
        expect(comparison().route).toBe('buy');
        expect(watch().route).toBe('buy');
        setRoutePin(TARGET, 13, 'craft');
        expect(watch()).toMatchObject({ route: 'craft', cost: 168 * M, realCost: 168 * M });
        expect(craft(watch()).eligibility.status).toBe('blocked');
    });
    test('Ultra and no-Artisan suggestions retain all-tier arithmetic and never change selected setup', () => {
        game.skills[0].level = 65;
        game.skills[1].level = 95;
        artisan();
        const before = structuredClone(game.drinks);
        const alternatives = craft(watch()).alternatives;
        expect(alternatives).toContainEqual(
            expect.objectContaining({
                label: 'Requires Ultra cheesesmithing Tea + Ultra crafting Tea',
                // 32.4 raw shards are bought as 33
                materialsCost: 153.3 * M,
                realCost: 153.3 * M,
            })
        );
        expect(alternatives).toContainEqual(
            expect.objectContaining({ label: 'Without Artisan', materialsCost: 154 * M, realCost: 154 * M })
        );
        expect(game.drinks).toEqual(before);
        expect(watch().route).toBe('buy');
    });
    test('unknown skill remains distinct from blocked and eligible for Auto', () => {
        game.skills = [];
        expect(watch().route).toBe('craft');
        expect(craft(watch()).eligibility.status).toBe('unknown');
        expect(comparison().route).toBe('craft');
        expect(craft(comparison()).eligibility.status).toBe('unknown');
    });
    test('missing quote for blocked intermediate retains a blocked diagnostic on both surfaces', () => {
        delete game.prices[SHARD + ':0'];
        expect(craft(watch()).eligibility.status).toBe('blocked');
        expect(craft(comparison()).eligibility.status).toBe('blocked');
        expect(craft(comparison()).eligibility.message).toContain('Audit shard');
        expect(craft(comparison()).cash).toBeNull();
        game.prices[SHARD + ':0'] = { ask: M, bid: M };
        expect(craft(comparison())).toMatchObject({ cash: 170 * M, eligibility: { status: 'available' } });
    });
    test('an unrelated unpriced raw leaf does not revive a blocked recipe for a buyable intermediate', () => {
        const composite = '/items/composite';
        const missing = '/items/unpriced_raw';
        game.details[composite] = { name: 'Composite', isTradable: true };
        game.details[missing] = { name: 'Unpriced raw', isTradable: true };
        game.actions['/actions/composite'] = {
            hrid: '/actions/composite',
            name: 'Composite',
            type: '/action_types/cheesesmithing',
            levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 60 },
            inputItems: [
                { itemHrid: SHARD, count: 1 },
                { itemHrid: missing, count: 1 },
            ],
            outputItems: [{ itemHrid: composite, count: 1 }],
        };
        game.actions['/actions/refine'].inputItems = [{ itemHrid: composite, count: 1 }];
        expect(plan(composite).children.find((child) => child.itemHrid === SHARD)).toMatchObject({
            strategy: 'buy',
            buyPrice: M,
        });
        expect(craft(comparison())).toMatchObject({ cash: null, eligibility: { status: 'available' } });
    });
    test('a raw material without a quote has no invented skill block', () => {
        delete game.actions['/actions/shard'];
        delete game.prices[SHARD + ':0'];
        expect(craft(comparison())).toMatchObject({ cash: null, eligibility: { status: 'available' } });
    });
});

describe('the Crafts button on a card', () => {
    beforeEach(initializeRoutes);
    afterEach(() => delete window.Toolasha);

    test('moves the cost, the card and the shopping list, and is saved with the target', async () => {
        game.skills[1].level = 100;
        game.actions['/actions/shard'].category = '/action_categories/crafting/lumber';
        equipmentSavingsPanel.show();
        const button = () => equipmentSavingsPanel.panel.querySelector('[data-craft-depth]');

        expect(button().dataset.craftDepth).toBe('cheapest');
        const cheapest = watch();
        expect(cheapest.inputCosts[SHARD].crafted).toBe(true);

        button().click();
        expect(savingsTargets()[0].craftDepth).toBe('noProcessing');
        expect(watch().inputCosts[SHARD].crafted).toBe(false);
        expect(watch().cost - cheapest.cost).toBe(20 * M - 4 * M);

        button().click();
        expect(watch()).toMatchObject({ craftDepth: 'lastOnly', forcedCrafts: [] });
        const [, , options] = await clickBill();
        expect(options.upgradeBaseAcquisition.inputCrafts).toBeUndefined();

        // Nobody sells the shard: still crafted, and the card says so
        delete game.prices[SHARD + ':0'];
        game.details[SHARD].isTradable = false;
        equipmentSavingsPanel.render();
        expect(watch().forcedCrafts).toEqual([SHARD]);
        expect(equipmentSavingsPanel.panel.querySelector('[data-forced-crafts]').dataset.forcedCrafts).toBe(SHARD);

        button().click();
        expect(savingsTargets()[0]).not.toHaveProperty('craftDepth');
        expect(text()).not.toContain(FAILED);
    });
});

describe('route-aware shopping consumer', () => {
    beforeEach(initializeRoutes);
    afterEach(() => delete window.Toolasha);
    test('owned +12 enhancement route does not buy a second +0 base', async () => {
        game.prices[BASE + ':12'].bid = 10 * M;
        expect(watch()).toMatchObject({ route: 'craft', cost: 100 * M, realCost: 109.6 * M, upgradeBaseLevel: 0 });
        const [action, count, options] = await clickBill();
        const actual = await vi.importActual('../../utils/material-calculator.js');
        const requirements = actual.calculateMaterialRequirements(action, count, false, options);
        const base = requirements.find((row) => row.itemHrid === BASE);
        expect(base).toMatchObject({
            isUpgradeItem: true,
            missing: 0,
            enhancementLevel: 12,
            requiresEnhancement: true,
            acquisition: { kind: 'owned-enhance', startLevel: 12, targetLevel: 13 },
        });
        expect(requirements.find((row) => row.itemHrid === SHARD)).toMatchObject({
            required: 100,
            recipeRequired: 20,
            enhancementRequired: 80,
            missing: 100,
        });
    });
    test.each([
        {
            label: 'worn copy without count',
            inventory: [{ itemHrid: BASE, enhancementLevel: 12, itemLocationHrid: '/item_locations/main_hand' }],
        },
        {
            label: 'three-copy stack',
            inventory: [
                { itemHrid: BASE, enhancementLevel: 12, count: 3, itemLocationHrid: '/item_locations/inventory' },
            ],
        },
    ])('keeps the $label as a preparation step, not an already crafted +13', async ({ inventory }) => {
        game.prices[BASE + ':12'].bid = 10 * M;
        game.inventory = inventory;
        const [action, count, options] = await clickBill();
        const actual = await vi.importActual('../../utils/material-calculator.js');
        const base = actual
            .calculateMaterialRequirements(action, count, false, options)
            .find((row) => row.itemHrid === BASE);
        expect(base).toMatchObject({
            missing: 0,
            requiresEnhancement: true,
            enhancementLevel: 12,
            acquisitionUnavailable: false,
        });
        expect(game.inventory).toEqual(inventory);
    });
    test.each(['removed', 'listed', 'zero'])(
        'revalidates an owned copy that is %s after the card is rendered',
        async (change) => {
            game.prices[BASE + ':12'].bid = 10 * M;
            const [action, count, options] = await clickBill();
            if (change === 'removed') game.inventory = [];
            if (change === 'listed') game.inventory[0].itemLocationHrid = '/item_locations/market_listing';
            if (change === 'zero') game.inventory[0].count = 0;
            const actual = await vi.importActual('../../utils/material-calculator.js');
            const base = actual
                .calculateMaterialRequirements(action, count, false, options)
                .find((row) => row.itemHrid === BASE);
            expect(base).toMatchObject({
                missing: 1,
                enhancementLevel: 12,
                acquisitionUnavailable: true,
                isTradeable: false,
            });
        }
    );
    test('a stale bag-source quote cannot switch to the same-level worn copy it already credits as sold', async () => {
        game.prices[BASE + ':12'].bid = 10 * M;
        const worn = { itemHrid: BASE, enhancementLevel: 12 };
        game.equipment.set('/item_locations/main_hand', worn);
        game.inventory = [
            { ...worn, count: 1, itemLocationHrid: '/item_locations/inventory' },
            { ...worn, itemLocationHrid: '/item_locations/main_hand' },
        ];
        const quoted = watch();
        expect(quoted.wornConsumed).toBe(false);
        expect(quoted.cost).toBe(90.4 * M);
        const [action, count, options] = await clickBill();
        expect(options.upgradeBaseAcquisition.sourceLocation).toBe('/item_locations/inventory');
        game.inventory.shift();
        const actual = await vi.importActual('../../utils/material-calculator.js');
        expect(
            actual.calculateMaterialRequirements(action, count, false, options).find((line) => line.itemHrid === BASE)
        ).toMatchObject({ have: 0, missing: 1, acquisitionUnavailable: true });
    });
    test('fresh enhancement buys +0, retains the final +13 prerequisite and includes its enhancement inputs', async () => {
        game.inventory = [];
        game.prices[BASE + ':0'].ask = 5 * M;
        const [action, count, options] = await clickBill();
        expect(options.upgradeBaseAcquisition).toMatchObject({ kind: 'fresh-enhance', startLevel: 0, targetLevel: 13 });
        const actual = await vi.importActual('../../utils/material-calculator.js');
        const requirements = actual.calculateMaterialRequirements(action, count, false, options);
        expect(requirements.find((row) => row.itemHrid === BASE)).toMatchObject({
            missing: 1,
            requiresEnhancement: true,
        });
        expect(requirements.find((row) => row.itemHrid === SHARD).required).toBe(100);
    });
    test('an owned over-level base never labels a selected lower-level purchase as already held', async () => {
        game.inventory = [
            { itemHrid: BASE, enhancementLevel: 15, count: 3, itemLocationHrid: '/item_locations/inventory' },
        ];
        const original = structuredClone(game.inventory);
        expect(watch().upgradeBaseAcquisition).toMatchObject({ kind: 'buy', startLevel: 13, targetLevel: 13 });
        const [action, count, options] = await clickBill();
        const actual = await vi.importActual('../../utils/material-calculator.js');
        const requirements = actual.calculateMaterialRequirements(action, count, false, options);
        expect(requirements.find((row) => row.itemHrid === BASE)).toMatchObject({ enhancementLevel: 13, missing: 1 });
        expect(text()).toContain('buy a +13 base, counted in');
        expect(text()).not.toContain('you have one');
        expect(game.inventory).toEqual(original);

        game.inventory.push({
            itemHrid: BASE,
            enhancementLevel: 13,
            count: 1,
            itemLocationHrid: '/item_locations/inventory',
        });
        equipmentSavingsPanel.render();
        expect(watch().upgradeBaseAcquisition).toMatchObject({ kind: 'owned', startLevel: 13, targetLevel: 13 });
        expect(text()).toContain('you have one');
        expect(text()).not.toContain('buy a +13 base');
    });

    test('bought +13 route shopping really includes one +13 and twenty purchased blocked intermediates', async () => {
        const [action, count, options] = await clickBill();
        const actual = await vi.importActual('../../utils/material-calculator.js');
        const requirements = actual.calculateMaterialRequirements(action, count, false, options);
        expect(requirements.find((row) => row.itemHrid === BASE)).toMatchObject({ enhancementLevel: 13, missing: 1 });
        expect(requirements.find((row) => row.itemHrid === SHARD)).toMatchObject({ missing: 20 });
    });
});

describe('audit current and kept worn copies', () => {
    beforeEach(initializeRoutes);
    afterEach(() => delete window.Toolasha);
    test('a bought +13 base leaves exactly one worn +12 sale credit', () => {
        game.equipment.set('/item_locations/main_hand', { itemHrid: BASE, enhancementLevel: 12 });
        game.inventory.push({ itemHrid: BASE, enhancementLevel: 12, itemLocationHrid: '/item_locations/main_hand' });
        game.candidateOverrides = { currentHrid: BASE, currentLevel: 12, removedItems: undefined };
        expect(watch()).toMatchObject({ route: 'craft', cost: 70 * M, realCost: 70 * M });
        expect(comparison()).toMatchObject({ route: 'craft', cash: 70 * M, real: 70 * M });
        expect(craft(comparison())).toMatchObject({ credit: 100 * M, consumed: [] });
    });
    test('keeping the worn base removes its sale credit in both models', () => {
        game.equipment.set('/item_locations/main_hand', { itemHrid: BASE, enhancementLevel: 12 });
        game.inventory.push({ itemHrid: BASE, enhancementLevel: 12, itemLocationHrid: '/item_locations/main_hand' });
        setNoSell(true);
        game.candidateOverrides = {
            currentHrid: BASE,
            currentLevel: 12,
            removedItems: [],
            keptItems: [{ hrid: BASE, enhancementLevel: 12 }],
        };
        expect(watch()).toMatchObject({ route: 'craft', cost: 170 * M, realCost: 170 * M });
        expect(comparison()).toMatchObject({ route: 'craft', cash: 170 * M, real: 170 * M });
    });
    test('changing the buy mode reprices both target and base alternatives', () => {
        game.profitMode = 'patientBuy';
        expect(watch()).toMatchObject({ route: 'craft', cost: 150 * M, realCost: 150 * M, upgradeBaseLevel: 13 });
        expect(comparison()).toMatchObject({ route: 'craft', cash: 150 * M, real: 150 * M });
    });
});

describe('the advisor ranks a supported row on the shared route', () => {
    beforeEach(initializeRoutes);
    afterEach(() => delete window.Toolasha);
    const own = (c = candidate()) => {
        const was = game.compareRoutes;
        game.compareRoutes = false;
        const quote = { cost: calculateUpgradeCost(c, data()), detail: explainUpgradeCost(c, data()) };
        game.compareRoutes = was;
        return quote;
    };
    const priced = (c = candidate(), isSelf = true) => ({
        cost: calculateUpgradeCost(c, data(), isSelf),
        detail: explainUpgradeCost(c, data(), isSelf),
    });
    const wornRow = () => ({
        type: 'enhancement',
        currentHrid: TARGET,
        currentLevel: 10,
        upgradeHrid: TARGET,
        upgradeLevel: 13,
    });
    const wearTarget = () => {
        const worn = { itemHrid: TARGET, enhancementLevel: 10 };
        game.equipment.set('/item_locations/main_hand', worn);
        game.inventory.push({ ...worn, itemLocationHrid: '/item_locations/main_hand' });
    };

    test('Craft wins: Cost, breakdown and shopping all follow the craft; off restores the advisor quote', () => {
        const before = own();
        const beforeCandidate = structuredClone(candidate());
        expect(before.cost).toBe(180 * M);
        const { cost, detail } = priced();
        expect(cost).toBe(170 * M);
        // The advisor and Equipment Watch now quote one figure for one route
        expect(watch()).toMatchObject({ route: 'craft', realCost: cost });
        expect(detail).toMatchObject({ net: 170 * M, gross: 170 * M, credit: 0, source: 'craft', ladder: null });
        expect(detail.sharedRoute).toMatchObject({
            applied: true,
            route: 'craft',
            real: 170 * M,
            advisorNet: 180 * M,
            shop: {
                kind: 'craft',
                actionHrid: '/actions/refine',
                upgradeItemLevel: 13,
                upgradeBaseAcquisition: { kind: 'buy', itemHrid: BASE, startLevel: 13, targetLevel: 13 },
                bill: [
                    { itemHrid: SHARD, enhancementLevel: 0, count: 20 },
                    { itemHrid: BASE, enhancementLevel: 13, count: 1 },
                ],
            },
        });
        // Nothing from the advisor's own route survives into the figure
        expect(detail.enhanceSource).toBeNull();
        expect(detail.buys).toEqual([expect.objectContaining({ hrid: TARGET, price: 170 * M, source: 'craft' })]);
        expect(candidate()).toEqual(beforeCandidate);
        game.compareRoutes = false;
        expect(calculateUpgradeCost(candidate(), data())).toBe(before.cost);
        expect(explainUpgradeCost(candidate(), data())).toEqual(before.detail);
    });

    test('Buy wins: the listing is the advisor quote too, so nothing changes', () => {
        game.prices[TARGET + ':13'] = { ask: 100 * M, bid: 90 * M };
        const { cost, detail } = priced();
        expect(cost).toBe(100 * M);
        expect(cost).toBe(own().cost);
        expect(watch()).toMatchObject({ route: 'buy', realCost: cost });
        expect(detail.sharedRoute).toMatchObject({ applied: false, agrees: true, route: 'buy' });
    });

    test('Mirror wins on both models at one figure; the shared build bills the mirror and the listed copies', () => {
        game.prices[TARGET + ':11'] = { ask: 30 * M, bid: 29 * M };
        game.prices[TARGET + ':12'] = { ask: 40 * M, bid: 39 * M };
        game.prices['/items/philosophers_mirror:0'] = { ask: 10 * M, bid: 10 * M };
        const { cost, detail } = priced();
        expect(cost).toBe(80 * M);
        expect(watch()).toMatchObject({ route: 'mirror', realCost: cost });
        expect(detail.sharedRoute).toMatchObject({ applied: false, agrees: true, route: 'mirror' });
        expect(detail.acquisitionComparison.follow.mirror).toEqual({
            kind: 'mirror',
            bill: [
                { itemHrid: '/items/philosophers_mirror', enhancementLevel: 0, count: 1 },
                { itemHrid: TARGET, enhancementLevel: 12, count: 1 },
                { itemHrid: TARGET, enhancementLevel: 11, count: 1 },
            ],
        });
    });

    test('a dearer preferred route never raises the Cost', () => {
        game.prices[TARGET + ':13'] = { ask: 100 * M, bid: 90 * M };
        game.routePreference = 'craft';
        const { cost, detail } = priced();
        expect(cost).toBe(100 * M);
        expect(detail.sharedRoute).toMatchObject({ applied: false, route: 'craft', preference: 'craft' });
    });

    test('a held spare charged at its sale never raises the Cost', () => {
        // Owning the +12 base and enhancing it is the cheapest shared craft at 109.6M real, which a dearer
        // advisor quote would otherwise give way to; here the advisor's own buy is cheaper
        game.prices[BASE + ':12'].bid = 10 * M;
        game.prices[TARGET + ':13'] = { ask: 105 * M, bid: 100 * M };
        const { cost, detail } = priced();
        expect(cost).toBe(105 * M);
        expect(detail.sharedRoute.applied).toBe(false);
    });

    test('an unpriced input is never a free one: Craft is out and the advisor quote stands', () => {
        delete game.prices[SHARD + ':0'];
        delete game.actions['/actions/shard'];
        const { cost, detail } = priced();
        expect(detail.acquisitionComparison.routes.find((r) => r.id === 'craft').cash).toBeNull();
        expect(cost).toBe(180 * M);
        expect(detail.sharedRoute).toMatchObject({ applied: false, route: 'buy' });
    });

    test('nothing priced on any shared route keeps the advisor quote', () => {
        delete game.prices[SHARD + ':0'];
        delete game.actions['/actions/shard'];
        delete game.prices[TARGET + ':13'];
        const { cost, detail } = priced();
        expect(cost).toBe(own().cost);
        expect(detail.sharedRoute).toMatchObject({ applied: false, reason: 'No shared route is fully priced.' });
    });

    test('ask vs bid: patient buy reprices the craft on the bid side', () => {
        game.profitMode = 'patientBuy';
        const { cost, detail } = priced();
        expect(cost).toBe(150 * M);
        expect(watch()).toMatchObject({ route: 'craft', realCost: cost });
        expect(detail.sharedRoute).toMatchObject({ applied: true, route: 'craft', real: 150 * M });
    });

    test('a party member is priced on the advisor model, never from your bag or crafting setup', () => {
        const { cost, detail } = priced(candidate(), false);
        game.compareRoutes = false;
        expect(cost).toBe(calculateUpgradeCost(candidate(), data(), false));
        expect(detail.sharedRoute).toMatchObject({ applied: false, reason: expect.stringContaining('Party') });
    });

    test('a trade-in row on a worn +10: the worn copy is sold once, after tax, against the craft', () => {
        wearTarget();
        // The advisor now takes the cheaper of the market trade and enhancing (80M here), so pin enhancing
        // high to keep the advisor quote on the trade this test is about
        game.enhanceCost = 500 * M;
        game.prices[TARGET + ':10'] = { ask: 60 * M, bid: 50 * M };
        expect(own(wornRow()).cost).toBe(180 * M - 48 * M);
        const { cost, detail } = priced(wornRow());
        expect(cost).toBe(170 * M - 48 * M);
        expect(detail).toMatchObject({ gross: 170 * M, credit: 48 * M, net: 122 * M, creditApplied: true });
        expect(detail.credits).toEqual([
            expect.objectContaining({ hrid: TARGET, enhancementLevel: 10, price: 48 * M }),
        ]);
    });

    test('an enhance of the worn copy keeps its Cost: the shared enhance route is the same one', () => {
        wearTarget();
        game.prices[TARGET + ':10'] = { ask: 60 * M, bid: 50 * M };
        delete game.prices[TARGET + ':13'];
        expect(own(wornRow()).cost).toBe(80 * M);
        const { cost, detail } = priced(wornRow());
        expect(cost).toBe(80 * M);
        expect(detail.sharedRoute).toMatchObject({
            applied: false,
            route: 'enhance',
            agrees: true,
            reason: 'Same as the advisor quote.',
        });
    });

    test('a resale credit larger than the route spends keeps the advisor quote', () => {
        wearTarget();
        game.prices[TARGET + ':10'] = { ask: 300 * M, bid: 250 * M };
        const { cost, detail } = priced(wornRow());
        expect(cost).toBe(own(wornRow()).cost);
        expect(detail.sharedRoute.applied).toBe(false);
    });

    test.each([
        [
            'an owned base needs enhancing first',
            () => (game.prices[BASE + ':12'].bid = 10 * M),
            'enhances your held base first',
        ],
        ['the craft may not start', () => (game.skills = []), 'not known to be startable'],
    ])('Craft wins but %s: cost and shopping both stay on the advisor quote', (_label, setup, reason) => {
        setup();
        const { cost, detail } = priced();
        expect(detail.acquisitionComparison.route).toBe('craft');
        expect(cost).toBe(own().cost);
        expect(detail.net).toBe(own().cost);
        expect(detail.sharedRoute.applied).toBe(false);
        expect(detail.sharedRoute.reason).toContain(reason);
    });

    describe('a held base already at the recipe level', () => {
        const holdAtLevel = () => {
            // A spare bag copy at the level a retaining recipe asks for, cheap to give up
            game.prices[BASE + ':13'].bid = 10 * M;
            game.inventory.push({
                itemHrid: BASE,
                enhancementLevel: 13,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            });
        };

        test('Craft on the held copy is followed: the level, no base to buy, the materials only', () => {
            holdAtLevel();
            const { cost, detail } = priced();
            expect(detail.acquisitionComparison.routes.find((r) => r.id === 'craft').baseAcquisition).toBe('owned');
            expect(detail.acquisitionComparison.route).toBe('craft');
            expect(detail.sharedRoute.applied).toBe(true);
            expect(detail.sharedRoute.shop).toEqual({
                kind: 'craft',
                actionHrid: '/actions/refine',
                upgradeItemLevel: 13,
                upgradeBaseAcquisition: {
                    kind: 'owned',
                    itemHrid: BASE,
                    startLevel: 13,
                    targetLevel: 13,
                    sourceLocation: '/item_locations/inventory',
                },
                bill: [{ itemHrid: SHARD, enhancementLevel: 0, count: 20 }],
                target: { itemHrid: TARGET, level: 13 },
            });
            // The cost is the shards plus the sale the held copy gives up, as the route priced it
            expect(cost).toBe(20 * M + 10 * M * 0.96);
        });

        test('a held copy that sells for more than a listed one costs is still the one used', () => {
            holdAtLevel();
            game.prices[BASE + ':13'].bid = 160 * M;
            const { cost, detail } = priced();
            expect(detail.sharedRoute).toMatchObject({
                applied: true,
                shop: { upgradeBaseAcquisition: { kind: 'owned', startLevel: 13 } },
            });
            expect(cost).toBe(20 * M + 160 * M * 0.96);
        });

        test('a spare copy gone since the advice reads as the route out of date, never a base to buy', () => {
            holdAtLevel();
            const { detail } = priced();
            const shop = detail.sharedRoute.shop;
            // Sold (or used, or reserved) after the analysis
            game.inventory = game.inventory.filter((item) => item.itemHrid !== BASE);
            const base = calculateMaterialRequirements('/actions/refine', 1, false, {
                upgradeItemLevel: shop.upgradeItemLevel,
                upgradeBaseAcquisition: shop.upgradeBaseAcquisition,
            }).find((line) => line.itemHrid === BASE);
            expect(base.acquisitionUnavailable).toBe(true);
        });

        test('the spare copy is not spent twice: the bill never buys the base', () => {
            holdAtLevel();
            const { detail } = priced();
            expect(detail.sharedRoute.shop.bill.map((line) => line.itemHrid)).not.toContain(BASE);
        });

        const wearAt = (level) => {
            game.prices[BASE + ':' + level] = { ask: 150 * M, bid: 10 * M };
            const worn = { itemHrid: BASE, enhancementLevel: level };
            game.equipment.set('/item_locations/main_hand', worn);
            // No bag copy: the worn one is the only base
            game.inventory = [{ ...worn, count: 1, itemLocationHrid: '/item_locations/main_hand' }];
            return { ...candidate(), removedItems: [{ hrid: BASE, enhancementLevel: level }] };
        };

        test('the worn copy the row replaces, already at the level, is followed and counted where it is', () => {
            const { detail } = priced(wearAt(13));
            expect(detail.acquisitionComparison.routes.find((r) => r.id === 'craft').baseAcquisition).toBe('owned');
            expect(detail.sharedRoute.applied).toBe(true);
            expect(detail.sharedRoute.shop).toMatchObject({
                kind: 'craft',
                upgradeItemLevel: 13,
                upgradeBaseAcquisition: {
                    kind: 'owned',
                    itemHrid: BASE,
                    startLevel: 13,
                    targetLevel: 13,
                    sourceLocation: '/item_locations/main_hand',
                },
                bill: [{ itemHrid: SHARD, enhancementLevel: 0, count: 20 }],
            });
            // The count the shopping opens takes the worn copy as the base: nothing to buy but shards
            const lines = calculateMaterialRequirements('/actions/refine', 1, false, {
                upgradeItemLevel: 13,
                upgradeBaseAcquisition: detail.sharedRoute.shop.upgradeBaseAcquisition,
            });
            const base = lines.find((line) => line.itemHrid === BASE);
            expect(base).toMatchObject({ missing: 0, have: 1 });
            expect(base.acquisitionUnavailable).toBe(false);
        });

        test('an ordinary count never takes a worn copy as spare', () => {
            wearAt(13);
            const base = calculateMaterialRequirements('/actions/refine', 1, false, { upgradeItemLevel: 13 }).find(
                (line) => line.itemHrid === BASE
            );
            expect(base.missing).toBe(1);
        });

        test('a worn copy below the level is still refused', () => {
            const { detail } = priced(wearAt(12));
            expect(detail.acquisitionComparison.follow.craft).toBeUndefined();
            if (detail.acquisitionComparison.routes.find((r) => r.id === 'craft').baseAcquisition === 'owned')
                expect(detail.acquisitionComparison.followReason.craft).toContain('enhances your held base first');
            expect(detail.sharedRoute.shop?.upgradeBaseAcquisition?.kind).not.toBe('owned');
        });
    });

    test('a refined target compares Buy and Craft only, and Craft sets its Cost', () => {
        const REF = '/items/spear_refined';
        game.details[REF] = { ...game.details[TARGET], name: 'Spear (R)' };
        game.actions['/actions/refine'].outputItems = [{ itemHrid: REF, count: 1 }];
        game.prices[REF + ':13'] = { ask: 180 * M, bid: 170 * M };
        game.prices['/items/philosophers_mirror:0'] = { ask: M, bid: M };
        game.candidateOverrides = { upgradeHrid: REF };
        const { cost, detail } = priced();
        expect(detail.acquisitionComparison.routes.map((r) => r.id)).not.toContain('mirror');
        expect(cost).toBe(Math.min(own().cost, 170 * M));
        expect(detail.net).toBe(cost);
    });

    test('a merged acquisition stays on the advisor model, members included', () => {
        expect(priced({ ...candidate(), mergedAcquisition: true }).cost).toBe(180 * M);
        const member = (skillKey) => ({ candidate: { ...candidate(), skillKey }, cost: 170 * M });
        const merged = priceMergedAcquisition([member('/skills/a'), member('/skills/b'), member('/skills/c')], data());
        expect(merged.cost).toBe(180 * M);
        expect(merged.costDetail.sharedRoute).toMatchObject({
            applied: false,
            reason: expect.stringContaining('Merged'),
        });
        expect(priceMergedAcquisition([member('/skills/a')], data()).cost).toBe(170 * M);
    });

    test('the Lab breakdown keeps its kept-gear note on a route-priced row', () => {
        const row = { ...candidate(), keptItems: [{ hrid: BASE, enhancementLevel: 12 }] };
        const detail = explainLabCandidateCost(row, data());
        expect(detail.sharedRoute).toMatchObject({ applied: true, route: 'craft' });
        expect(detail.kept).toEqual([expect.objectContaining({ hrid: BASE, enhancementLevel: 12 })]);
        expect(detail.net).toBe(calculateUpgradeCost(row, data()));
    });

    test('a Mirror build using a held copy agrees with the advisor, which uses it too', () => {
        game.prices[TARGET + ':11'] = { ask: 30 * M, bid: 29 * M };
        game.prices[TARGET + ':12'] = { ask: 40 * M, bid: 20 * M };
        game.prices['/items/philosophers_mirror:0'] = { ask: 10 * M, bid: 10 * M };
        game.inventory.push({
            itemHrid: TARGET,
            enhancementLevel: 12,
            count: 1,
            itemLocationHrid: '/item_locations/inventory',
        });
        const { cost, detail } = priced();
        const mirror = detail.acquisitionComparison.routes.find((r) => r.id === 'mirror');
        expect(mirror.consumed).toHaveLength(1);
        expect(mirror.forgone).toBeCloseTo(20 * M * 0.96, 6);
        expect(cost).toBe(own().cost);
        // The held +12 is used, not bought
        expect(detail.acquisitionComparison.follow.mirror.bill).not.toContainEqual(
            expect.objectContaining({ enhancementLevel: 12 })
        );
    });

    test('a replaced copy with no sale quote is never credited as free: the advisor quote stands', () => {
        wearTarget();
        game.enhanceCost = 500 * M;
        const { cost, detail } = priced(wornRow());
        expect(detail.sharedRoute).toMatchObject({ applied: false, reason: expect.stringContaining('no sale quote') });
        expect(cost).toBe(own(wornRow()).cost);
    });

    test('a custom price on any Mirror rung keeps the advisor quote', () => {
        game.prices[TARGET + ':11'] = { ask: 30 * M, bid: 29 * M };
        game.prices[TARGET + ':12'] = { ask: 40 * M, bid: 39 * M };
        game.prices['/items/philosophers_mirror:0'] = { ask: 10 * M, bid: 10 * M };
        game.custom = { [`${TARGET}:11:buy`]: 1 };
        const { detail } = priced();
        expect(detail.sharedRoute).toMatchObject({ applied: false, reason: expect.stringContaining('custom price') });
    });

    test('a pricing failure in one row loses its shared route only, never the Cost', () => {
        const before = own().cost;
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        game.compareRoutesThrows = true;
        try {
            expect(calculateUpgradeCost(candidate(), data())).toBe(before);
        } finally {
            game.compareRoutesThrows = false;
            spy.mockRestore();
        }
    });
});

describe('routes that start from another copy', () => {
    const BAG = '/item_locations/inventory';
    const rows = (value) => Object.fromEntries(value.routes.map((row) => [row.id, row]));
    const tableRow = (id, level = 7) =>
        explainUpgradeCost({ ...candidate(), upgradeLevel: level }, data()).acquisitionComparison.routes.find(
            (row) => row.id === id
        );
    const own = (itemHrid, enhancementLevel, extra = {}) =>
        game.inventory.push({ itemHrid, enhancementLevel, count: 1, itemLocationHrid: BAG, ...extra });
    const card = () => {
        equipmentSavingsPanel.show();
        equipmentSavingsPanel.render();
        expect(text()).not.toContain(FAILED);
        return equipmentSavingsPanel.panel;
    };
    const press = (label) => {
        const button = [...card().querySelectorAll('button')].find((el) => el.textContent.includes(label));
        expect(button, label).toBeTruthy();
        button.click();
        return button;
    };

    beforeEach(() => {
        initializeRoutes();
        resetEquipmentSavings();
        game.actions['/actions/refine'].retainAllEnhancement = false;
        game.inventory = [];
        game.locked = null;
        game.goldRate = 0;
        game.gameMode = null;
        Object.assign(game.details[TARGET], { itemLevel: 90, enhancementCosts: [{ itemHrid: SHARD, count: 1 }] });
        game.enhanceOpens = [];
        game.enhanceStep = 10 * M;
        game.prices = {
            [SHARD + ':0']: { ask: M, bid: M },
            [TARGET + ':7']: { ask: 200 * M, bid: 190 * M },
        };
        window.Toolasha.Sim = { upgradeAdvisor: upgradeAdvisorModule };
        watchTarget(TARGET, 7);
    });
    afterEach(() => {
        game.enhanceStep = null;
        delete window.Toolasha;
    });

    test('Auto takes a craft from an enhanced base, at the price the upgrade table shows', async () => {
        // 20 shards and a +10, which always lands on +7
        game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
        expect(watch()).toMatchObject({ route: 'craft', cost: 120 * M, realCost: 120 * M, upgradeBaseLevel: 10 });
        expect(rows(watch()).craft).toMatchObject({ label: 'Craft from +10', real: tableRow('craft').real });
        expect(card().textContent).toContain('always +7');
        expect(card().querySelector('[data-average-note]')).toBeNull();
        expect(await clickBill()).toEqual([
            '/actions/refine',
            1,
            {
                upgradeItemLevel: 10,
                claimedBy: [`equipmentWatch:${TARGET}::7`],
                upgradeBaseAcquisition: { kind: 'buy', itemHrid: BASE, startLevel: 10, targetLevel: 10 },
            },
        ]);
    });

    test.each([
        ['bought at +0', () => (game.prices[BASE + ':0'] = { ask: 60 * M, bid: 50 * M }), 'Craft from +0, enhance'],
        ['held at +2', () => own(BASE, 2), 'Craft from your +2, enhance'],
        ['landing on the target', () => (game.prices[BASE + ':10'] = { ask: 60 * M, bid: 50 * M }), 'Craft from +10'],
    ])('the craft label says when it also enhances: a base %s', (_label, setup, label) => {
        setup();
        game.prices[BASE + ':2'] = { ask: 0, bid: 10 * M };
        expect(watch().routes.find((row) => row.id === 'craft').label).toBe(label);
        const plan = `Plain Spear +${label.match(/\d+/)[0]}${label.includes('enhance') ? ' and enhance it' : ''}.`;
        expect(costFigureTitle(watch())).toContain(plan);
    });

    describe('a base crafted for the craft', () => {
        const INGOT = '/items/ingot';
        beforeEach(() => {
            game.details[INGOT] = { name: 'Ingot', isTradable: true };
            game.actions['/actions/plain'] = {
                hrid: '/actions/plain',
                name: 'Plain spear',
                type: '/action_types/crafting',
                levelRequirement: { skillHrid: '/skills/crafting', level: 50 },
                inputItems: [{ itemHrid: INGOT, count: 10 }],
                outputItems: [{ itemHrid: BASE, count: 1 }],
            };
            // To +7: 20M of shards, the base, and 70M of enhancing from +0
            game.prices[BASE + ':0'] = { ask: 60 * M, bid: 50 * M };
            game.prices[INGOT + ':0'] = { ask: 3 * M, bid: 3 * M };
        });
        const ingots = (ask) => (game.prices[INGOT + ':0'] = { ask, bid: ask });
        const asked = (lines) =>
            Object.fromEntries(lines.filter((line) => !line.crafted).map((line) => [line.itemHrid, line.missing]));

        test('Crafts: no processing buys a base dearer to craft from bought parts, and the lock walks on', () => {
            game.actions = {
                ...game.actions,
                '/actions/ingot': {
                    hrid: '/actions/ingot',
                    name: 'Ingot',
                    type: '/action_types/crafting',
                    category: '/action_categories/cheesesmithing/material',
                    levelRequirement: { skillHrid: '/skills/crafting', level: 1 },
                    inputItems: [{ itemHrid: RAW, count: 2 }],
                    outputItems: [{ itemHrid: INGOT, count: 1 }],
                },
            };
            ingots(9 * M);
            game.prices[RAW + ':0'] = { ask: 100_000, bid: 100_000 };
            card().querySelector('[data-target-route] button, button[data-target-route]').click();
            expect(watch()).toMatchObject({ inForce: true, start: { crafted: true } });

            card().querySelector('[data-craft-depth]').click();

            expect(watch()).toMatchObject({ craftDepth: 'noProcessing', inForce: true, start: { crafted: false } });
            expect(card().querySelector('[data-route-steps]')).not.toBeNull();
            expect(card().querySelector('[data-target-route]').textContent).not.toContain('both');
            expect(watch().lock.crafted).toBe(true);
        });

        test('Crafts: last only still crafts a locked base nobody sells, beside a listed higher copy', () => {
            card().querySelector('[data-target-route] button, button[data-target-route]').click();
            expect(watch()).toMatchObject({ inForce: true, lock: { crafted: true, level: 0 } });
            game.prices[BASE + ':0'] = { ask: 60 * M, bid: 60 * M, askEstimated: true };
            game.prices[BASE + ':1'] = { ask: 1 * M, bid: 1 * M };

            card().querySelector('[data-craft-depth]').click();
            card().querySelector('[data-craft-depth]').click();

            expect(watch()).toMatchObject({ craftDepth: 'lastOnly', inForce: true, start: { crafted: true } });
            expect(watch().forcedCrafts).toContain(BASE);
            expect(card().querySelector('[data-target-route]').textContent).toContain('both from +0');
        });

        test('Crafts: last only buys the base, on a card locked to crafting it', () => {
            const crafts = () => card().querySelector('[data-craft-depth]');
            card().querySelector('[data-target-route] button, button[data-target-route]').click();
            expect(watch()).toMatchObject({ inForce: true, lock: { crafted: true, level: 0 } });

            crafts().click();
            crafts().click();

            expect(watch()).toMatchObject({ craftDepth: 'lastOnly', route: 'craft', inForce: true, pinNote: '' });
            expect(watch().start.crafted).toBe(false);
            expect(card().querySelector('[data-route-steps]')).not.toBeNull();
            expect(card().querySelector('[data-target-route]').textContent).not.toContain('both');
            expect(savingsTargets()[0].lock.crafted).toBe(true);
        });

        // Each row: the fresh route's real cost (null = not weighed or not cheaper), and what is counted, both in M: the
        // fresh route itself where the two are one figure. Then what crafting the base comes to for one spear, 30M
        // unless a row says otherwise, and why a cheaper fresh route is not counted
        test.each([
            ['is cheaper than the bought one', () => {}, 120, 'craft', 120],
            ['costs the same: the bought one stands', () => ingots(6 * M), null, 'craft', 150],
            ['is dearer', () => ingots(9 * M), null, 'craft', 150],
            ['has an input with no price', () => delete game.prices[INGOT + ':0'], null, 'craft', 150],
            ['needs a skill level the player lacks', () => (game.skills[1].level = 40), null, 'craft', 150],
            [
                // The planner then answers with buying it, at an ask the book does not really hold
                'cannot be crafted, with nobody selling one',
                () => {
                    game.skills[1].level = 40;
                    game.prices[BASE + ':0'] = { ask: 60 * M, bid: 60 * M, askEstimated: true };
                },
                null,
                'buy',
                200,
            ],
            ['has Artisan taken off its own materials', artisan, 115, 'craft', 115, 27],
            [
                'shares a craft that makes two',
                () => (game.actions['/actions/refine'].outputItems[0].count = 2),
                95,
                'craft',
                95,
                15,
            ],
            [
                'comes two to a craft',
                // One spear takes the whole craft
                () => (game.actions['/actions/plain'].outputItems[0].count = 2),
                120,
                'craft',
                120,
            ],
            ['beats a held one that sells well', () => own(BASE, 0), 120, 'craft', 138, 30, 'A held copy'],
            [
                'has a level need nobody knows',
                () => delete game.actions['/actions/plain'].levelRequirement,
                120,
                'craft',
                150,
                30,
                'not known to be startable',
            ],
            [
                'loses to a held one that sells low',
                () => own(BASE, 0) && (game.prices[BASE + ':0'].bid = 25 * M),
                null,
                'craft',
                114,
            ],
            [
                'is one of the materials too, as in the charm recipes',
                () => game.actions['/actions/refine'].inputItems.push({ itemHrid: BASE, count: 2 }),
                180,
                'craft',
                180,
            ],
        ])('one that %s', (_label, setup, fresh, route, counted, base = 30, reason = '') => {
            setup();
            const { craft: craftRow, freshCraft = craftRow?.label.startsWith('Craft both') ? craftRow : undefined } =
                rows(watch());
            expect(watch().route).toBe(route);
            expect(watch().realCost / M).toBeCloseTo(counted, 6);
            const { cost, detail } = (() => {
                const c = { ...candidate(), upgradeLevel: 7 };
                return { cost: calculateUpgradeCost(c, data()), detail: explainUpgradeCost(c, data()) };
            })();
            expect(cost).toBeCloseTo(watch().realCost, 0);
            const passed = detail.sharedRoute.passed?.find((other) => other.craftBase?.crafted);
            if (fresh === null || fresh === counted) {
                expect(rows(watch()).freshCraft).toBeUndefined();
                expect(passed).toBeUndefined();
                expect(Boolean(watch().start?.crafted)).toBe(fresh !== null);
                if (fresh === null) return;
                // Counted, so both buttons must buy what the figure is made of: the Cost less its enhancing
                const { applied, craftBase, pieces, shop } = detail.sharedRoute;
                expect({ applied, crafted: craftBase.crafted }).toEqual({ applied: true, crafted: true });
                expect(pieces.base / M).toBeCloseTo(base, 6);
                const list = (upgradeBaseAcquisition) =>
                    asked(calculateMaterialRequirements(shop.actionHrid, 1, false, { upgradeBaseAcquisition }));
                const wanted = list(watch().upgradeBaseAcquisition);
                expect(list(JSON.parse(JSON.stringify(shop.upgradeBaseAcquisition)))).toEqual(wanted);
                const worth = Object.entries(wanted).reduce(
                    (sum, [hrid, n]) => sum + n * game.prices[hrid + ':0'].ask,
                    0
                );
                // A target that comes two to a craft is bought for whole and counted by the copy
                const whole = game.actions['/actions/refine'].outputItems[0].count === 1;
                if (!whole) expect(worth).toBe(50 * M);
                else {
                    expect(worth).toBeCloseTo(watch().cost - watch().start.landing.finish, 0);
                    expect(Object.fromEntries(shop.bill.map((line) => [line.itemHrid, line.count]))).toEqual(wanted);
                }
                return;
            }
            expect(freshCraft).toMatchObject({ label: 'Craft both from +0, enhance', chosen: false });
            expect(freshCraft.real / M).toBeCloseTo(fresh, 6);
            // The card and the tables name one figure, and neither counts it
            expect(passed.real).toBeCloseTo(freshCraft.real, 0);
            expect(passed.pieces.base / M).toBeCloseTo(base, 6);
            expect(passed.reason).toContain(reason);
            expect(watch().passedOver).toMatchObject({ route: 'craft', crafted: true, real: freshCraft.real });
            expect(card().querySelector('[data-passed-over]').textContent).toContain(
                'craft both from +0 and enhance it'
            );
        });

        test('a held base with no sale price keeps the craft row, with the crafted base beside it', () => {
            delete game.prices[BASE + ':0'];
            own(BASE, 0);
            expect(rows(watch())).toMatchObject({
                craft: { label: 'Craft from your +0, enhance', real: null },
                freshCraft: { label: 'Craft both from +0, enhance', real: 120 * M },
            });
            setRoutePin(TARGET, 7, 'craft');
            expect(watch().upgradeBaseAcquisition).toMatchObject({ kind: 'owned', startLevel: 0 });
        });

        test('a bought base that is cheaper stays the counted price, and the button buys that base', async () => {
            ingots(9 * M);
            expect(watch().cost).toBe(150 * M);
            const [action, count, options] = await clickBill();
            expect(options.upgradeBaseAcquisition).toMatchObject({ kind: 'buy', itemHrid: BASE, startLevel: 0 });
            const bought = calculateMaterialRequirements(action, count, false, options).reduce(
                (sum, line) => sum + line.missing * game.prices[line.itemHrid + ':0'].ask,
                0
            );
            expect(bought + watch().start.landing.finish).toBe(watch().cost);
        });

        test.each([
            ['known', () => {}, 'available'],
            ['not known', () => delete game.actions['/actions/plain'].levelRequirement, 'unknown'],
        ])('the only priced route, by hand, its base level need %s', async (_label, setup, availability) => {
            setup();
            delete game.prices[BASE + ':0'];
            delete game.prices[TARGET + ':7'];
            expect(watch()).toMatchObject({ route: 'craft', cost: 120 * M, start: { crafted: true } });
            expect(costFigureTitle(watch())).toBe(
                '120.0M to craft the Plain Spear +0 first, then craft it from that and enhance it. ' +
                    'Enhancing is an average: your own run can cost more or less.'
            );
            const shown = card();
            expect(shown.textContent).toContain('Craft both from +0, enhance');
            expect(shown.textContent).toContain('craft it first: 30,000,000');
            expect(shown.querySelector('[data-craft-availability]').dataset.craftAvailability).toBe(availability);
            // The button buys what this price is made of: the ingots, never the spear
            const [action, count, options] = await clickBill();
            expect(options.upgradeBaseAcquisition).toMatchObject({ kind: 'craft', startLevel: 0 });
            expect(asked(calculateMaterialRequirements(action, count, false, options))).toEqual({
                [SHARD]: 20,
                [INGOT]: 10,
            });
            expect(20 * M + 10 * 3 * M + watch().start.landing.finish).toBe(watch().cost);
        });

        // Each row: the target's level, whether its recipe keeps the level, the card's figure in M and the list
        test.each([
            ['a plain craft', () => {}, 0, false, 50, { [SHARD]: 20, [INGOT]: 10 }],
            ['a craft that keeps the level', () => {}, 7, true, 130, { [SHARD]: 100, [INGOT]: 10 }],
            ['a base cheaper to buy', () => ingots(7 * M), 0, false, 80, { [SHARD]: 20, [BASE]: 1 }],
            [
                'a base nobody sells, which the player cannot craft',
                () => (game.prices[BASE + ':0'].askEstimated = true) && (game.skills[1].level = 40),
                0,
                false,
                80,
                { [SHARD]: 20, [BASE]: 1 },
            ],
            ['a base material with no price', () => ingots(0), 0, false, 80, { [SHARD]: 20, [BASE]: 1 }],
            [
                'no crafting planner',
                () => delete window.Toolasha.Actions.craftingPlanCalculator,
                0,
                false,
                80,
                { [SHARD]: 20, [BASE]: 1 },
            ],
        ])('the list buys what the price counted: %s', async (_label, setup, level, keeps, cost, list) => {
            resetEquipmentSavings();
            watchTarget(TARGET, level);
            game.actions['/actions/refine'].retainAllEnhancement = keeps;
            setup();
            expect(watch()).toMatchObject({ route: 'craft', cost: cost * M });
            const [action, count, options] = await clickBill();
            // As the marketplace module keeps it, and as Combat Sim writes it into the page
            const sent = JSON.parse(JSON.stringify(options));
            const bill = asked(calculateMaterialRequirements(action, count, false, sent));
            expect(bill).toEqual(list);
            const worth = Object.entries(bill).reduce((sum, [hrid, n]) => sum + n * game.prices[hrid + ':0'].ask, 0);
            expect(worth).toBe(watch().cost);
            if (list[INGOT]) expect(card().textContent).toMatch(/craft (it|a \+0) first/);
        });

        // Each row: the player's gold rate in M an hour, a setup, what the craft's three spears come to in M, and how
        // they are had. A spear takes an hour less the crafting level's efficiency, and crafting one saves 30M
        const wearOld = (bid = 10 * M) => {
            const old = {
                itemHrid: '/items/old_spear',
                enhancementLevel: 0,
                itemLocationHrid: '/item_locations/main_hand',
            };
            game.inventory.push(old);
            game.details[old.itemHrid] = { ...game.details[TARGET], name: 'Old Spear' };
            game.prices[old.itemHrid + ':0'] = { ask: bid, bid };
            game.equipment.set('/item_locations/main_hand', old);
        };
        const estimated = () => (game.prices[BASE + ':0'] = { ask: 8 * M, bid: 8 * M, askEstimated: true });
        const plans = [
            ['no gold rate', 0, () => {}, 90, { [INGOT]: 30 }],
            ['a worn piece sold towards it', 0, () => wearOld(), 90, { [INGOT]: 30 }],
            ['a worn piece that sells for more than all of it', 0, () => wearOld(400 * M), 90, { [INGOT]: 30 }],
            [
                // 6.3 ingots a spear: 13 for the two and 7 for the base
                'Artisan, which leaves part of an ingot',
                0,
                () => {
                    artisan();
                    game.actions['/actions/plain'].inputItems[0].count = 7;
                },
                60,
                { [INGOT]: 20 },
            ],
            ['a craft that saves more than its time is worth, which is no coins', 20, () => {}, 90, { [INGOT]: 30 }],
            ['a craft that saves less', 60, () => {}, 180, { [BASE]: 3 }],
            ['a craft that saves less, its materials held', 60, () => own(INGOT, 0, { count: 30 }), 90, { [INGOT]: 0 }],
            [
                'a craft that saves less, its held materials queued for something else',
                60,
                () => {
                    own(INGOT, 0, { count: 30 });
                    game.actions['/actions/other'] = {
                        type: '/action_types/crafting',
                        inputItems: [{ itemHrid: INGOT, count: 30 }],
                    };
                    game.queue = [{ actionHrid: '/actions/other', hasMaxCount: true, maxCount: 1, currentCount: 0 }];
                },
                180,
                { [BASE]: 3 },
            ],
            ['a craft the player lacks the level for', 0, () => (game.skills[1].level = 40), 180, { [BASE]: 3 }],
            ['a spear nobody sells, below what the craft costs', 60, estimated, 90, { [INGOT]: 30 }],
            [
                'an Iron Cow, who buys nothing that can be crafted',
                60,
                () => (game.gameMode = 'ironcow') && (game.prices[BASE + ':0'].ask = 8 * M),
                90,
                { [INGOT]: 30 },
            ],
        ];
        test.each(plans.flatMap(([label, ...row]) => [0, 7].map((level) => [`${label}, a +${level}`, level, ...row])))(
            'the card and the list follow one plan, two spears an input and one the base: %s',
            async (_label, level, rate, setup, spears, bought) => {
                game.actions['/actions/refine'].inputItems.push({ itemHrid: BASE, count: 2 });
                game.actions['/actions/plain'].baseTimeCost = 3600e9;
                game.goldRate = rate * M;
                game.prices[TARGET + ':7'] = { ask: 500 * M, bid: 1 };
                resetEquipmentSavings();
                watchTarget(TARGET, level);
                setup();
                // To +7 the craft lands short, for 70M of enhancing after it
                const sold = watch().worn?.bid || 0;
                expect(sold > 0).toBe(_label.includes('worn piece'));
                const shards = game.artisan ? 18 : 20;
                const cost = (shards + spears + (level ? 70 : 0)) * M - sold;
                // Selling for more than either costs, both routes need no coins
                if (cost < 0) setRoutePin(TARGET, level, 'craft');
                expect(watch()).toMatchObject({ route: 'craft', cost: Math.max(0, cost) });
                // The card's own lines come to its total: each ends in what it adds, or in no figure at all
                const shown = [...card().querySelectorAll('div')]
                    .filter((line) => line.children.length === 2 && line.children[1].tagName === 'SPAN')
                    .map((line) => line.textContent);
                const first = shown.findIndex((words) => words.startsWith(`${shards} × `));
                const last = shown.findIndex((words) => words.startsWith('Difference:'));
                const figures = shown
                    .slice(first, last + 1)
                    .map((words) => words.match(/([\u2212]?)([\d,]{5,})$/))
                    .filter(Boolean)
                    .map(([, sign, v]) => (sign ? -1 : 1) * Number(v.replaceAll(',', '')));
                expect(figures.pop()).toBe(cost);
                expect(figures.reduce((sum, figure) => sum + figure, 0)).toBe(cost);
                const [action, count, options] = await clickBill();
                const list = {};
                const sent = JSON.parse(JSON.stringify(options));
                for (const line of calculateMaterialRequirements(action, count, false, sent))
                    if (!line.crafted) list[line.itemHrid] = (list[line.itemHrid] || 0) + line.missing;
                expect(list).toEqual({ [SHARD]: shards, ...bought });
                if (!level) return;
                const { sharedRoute, net } = explainUpgradeCost({ ...candidate(), upgradeLevel: level }, data());
                // This candidate replaces nothing, so the table sells nothing
                expect(net).toBeCloseTo(cost + sold, 0);
                const bill = Object.fromEntries(sharedRoute.shop.bill.map((line) => [line.itemHrid, line.count]));
                // The table's bill is the whole plan, whatever is held
                if (!game.inventory.some((item) => item.itemHrid === INGOT)) expect(bill).toEqual(list);
            }
        );
    });

    test('Auto buys a lower copy and enhances it, says it is an average, and opens that level', () => {
        game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
        expect(watch()).toMatchObject({ route: 'lower', cost: 90 * M, realCost: 90 * M });
        expect(rows(watch()).lower).toMatchObject({ label: 'Buy +4, enhance', real: tableRow('enhance').real });
        expect(card().querySelector('[data-average-note]').textContent).toContain('Enhancing is an average');
        game.navigations = [];
        press('Buy the +4 on the market');
        expect(JSON.stringify(game.navigations)).toContain('4');
        expect(game.bills).toEqual([]);
    });

    test('a held lower copy is charged at the sale it gives up, buys nothing and opens Enhancing on it', () => {
        own(TARGET, 4, { hash: 'me::/item_locations/inventory::/items/refined_spear::4' });
        game.prices[TARGET + ':4'] = { ask: 130 * M, bid: 100 * M };
        expect(watch()).toMatchObject({ route: 'lower', cost: 30 * M, realCost: 126 * M });
        press('Open Enhancing on your +4');
        expect(game.enhanceOpens).toEqual(['me::/item_locations/inventory::/items/refined_spear::4']);
        expect(game.navigations).toEqual([]);
        game.inventory = [];
        // Sold since: the button says so rather than opening something else
        const button = [...equipmentSavingsPanel.panel.querySelectorAll('button')].find((el) =>
            el.textContent.includes('Open Enhancing')
        );
        button.click();
        expect(button.textContent).toBe('Put your +4 in the bag first');
        expect(game.enhanceOpens).toHaveLength(1);
    });

    test('a held copy the Enhance button would keep safe is named, not counted, as in the tables', () => {
        own(TARGET, 5);
        game.prices[TARGET + ':5'] = { ask: 0, bid: 100 * M };
        expect(watch().route).toBe('buy');
        expect(card().querySelector('[data-passed-over]').textContent).toBe(
            'Cheaper by hand: enhance your +5 (real cost 116.0M).'
        );
    });

    test('buying stays the route when the enhance would cost more, and both routes are still listed', () => {
        game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
        game.enhanceStep = 90 * M;
        expect(watch().route).toBe('buy');
        expect(rows(watch()).lower.real).toBe(330 * M);
        expect(card().querySelector('[data-average-note]')).toBeNull();
    });

    test('no price for the enhance is no route, never a free one', () => {
        game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
        game.enhanceStep = null;
        game.enhanceCost = null;
        expect(watch().route).toBe('buy');
        expect(rows(watch()).lower).toBeUndefined();
    });

    test('a locked copy is not spent', () => {
        own(TARGET, 4);
        game.prices[TARGET + ':4'] = { ask: 0, bid: 10 * M };
        game.locked = new Set([`${TARGET}:4`]);
        expect(rows(watch()).lower).toBeUndefined();
        game.locked = null;
        expect(rows(watch()).lower).toBeDefined();
    });

    test('a craft whose material is cheaper to craft too is counted, and its list buys what that takes', async () => {
        game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
        game.skills.find((skill) => skill.skillHrid === '/skills/crafting').level = 100;
        game.prices[RAW + ':0'] = { ask: 100_000, bid: 100_000 };
        expect(watch()).toMatchObject({ route: 'craft', cost: 104 * M, passedOver: null });
        expect(tableRow('craft').real).toBeCloseTo(104 * M, 0);
        const [action, count, options] = await clickBill();
        const lines = calculateMaterialRequirements(action, count, false, options).filter((line) => !line.crafted);
        expect(lines.map((line) => [line.itemHrid, line.enhancementLevel || 0, line.missing])).toEqual([
            [BASE, 10, 1],
            [RAW, 0, 40],
        ]);
    });

    test('the chip and the rows lock the new route, and the setting prefers it', () => {
        game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
        game.enhanceStep = 90 * M;
        game.routePreference = 'enhance';
        expect(watch()).toMatchObject({ route: 'lower', pin: null });
        game.routePreference = 'auto';
        press('Auto: Buy');
        expect(watch()).toMatchObject({ pin: 'buy' });
        press('Locked: Buy');
        expect(watch().pin).toBeNull();
        card().querySelector('[data-route-row="lower"]').click();
        expect(watch()).toMatchObject({ route: 'lower', pin: 'lower' });
        press('Locked: Buy +4, enhance');
        expect(watch().pin).toBeNull();
    });

    test('a pin to the new route is stored under a name an older build keeps and reads as Auto', () => {
        game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
        setRoutePin(TARGET, 7, 'lower');
        const stored = game.writes.at(-1);
        const target = Object.values((stored?.value || stored).targets)[0];
        expect(target.route).toBe('lower');
        expect(target.craft).toBeUndefined();
        // Every build deletes a stored 'enhance' or 'ladder' on load
        expect(['enhance', 'ladder']).not.toContain(target.route);
    });

    const wear = (itemHrid, enhancementLevel) => {
        const worn = { itemHrid, enhancementLevel, itemLocationHrid: '/item_locations/main_hand' };
        game.inventory.push({ ...worn, count: 1 });
        game.equipment.set('/item_locations/main_hand', worn);
        game.candidateOverrides = { removedItems: [{ hrid: itemHrid, enhancementLevel }] };
    };

    // 20M of shards. The held +10 always lands +7 and sells for its bid less tax, about 24.5M to 25M; a bought
    // +11 lands +7 too. Per row: what is held, the prices, then the base level counted and its real cost in M
    test.each([
        [
            'worn +10, a +11 bid under its sale (patient buying)',
            () => {
                game.profitMode = 'patientBuy';
                wear(BASE, 10);
                game.prices[BASE + ':11'] = { ask: 60 * M, bid: 21 * M };
            },
            ['owned', 10],
        ],
        ['+10 in the bag, a +11 asking under its sale', () => own(BASE, 10), ['owned', 10]],
        [
            'worn +10, a +11 really asking under its sale',
            () => {
                wear(BASE, 10);
                game.prices[BASE + ':11'] = { ask: 15 * M, bid: 14 * M };
            },
            ['owned', 10],
        ],
        [
            'a locked +10 sets no floor',
            () => {
                own(BASE, 10);
                game.locked = new Set([BASE + ':10']);
            },
            ['buy', 11],
        ],
        ['no held copy', () => {}, ['buy', 11]],
        [
            'a lower level is still bought when cheaper',
            () => {
                own(BASE, 10);
                game.prices[BASE + ':8'] = { ask: M, bid: M };
            },
            ['buy', 8],
        ],
        [
            'a +10 nobody bids on sets no floor',
            () => {
                own(BASE, 10);
                game.prices[BASE + ':10'] = { ask: 60 * M, bid: 0 };
            },
            ['buy', 11],
        ],
    ])('a dearer copy is never cheaper than selling the held one: %s', (_label, setup, [kind, level]) => {
        game.prices[BASE + ':10'] = { ask: 60 * M, bid: 26 * M };
        game.prices[BASE + ':11'] = { ask: 21 * M, bid: 20 * M };
        setup();
        const value = watch();
        expect(value.upgradeBaseAcquisition).toMatchObject({ kind, startLevel: level });
        expect(value.routes.find((row) => row.chosen).id).toBe('craft');
    });

    test('the card and the upgrade table keep the worn base; the buy price stays the market one', async () => {
        wear(BASE, 10);
        game.prices[BASE + ':10'] = { ask: 60 * M, bid: 26 * M };
        game.prices[BASE + ':11'] = { ask: 21 * M, bid: 20 * M };
        const value = watch();
        expect(value).toMatchObject({ route: 'craft', cost: 20 * M, realCost: 20 * M, wornConsumed: true });
        expect(rows(value).craft.label).toBe('Craft from your +10');
        expect(rows(value).ownCraft).toBeUndefined();
        const table = tableRow('craft');
        expect(table).toMatchObject({ baseAcquisition: 'owned', upgradeBaseLevel: 10 });
        expect(table.real).toBeCloseTo(value.realCost, 0);
        expect(card().textContent).toContain('always +7');
        expect((await clickBill())[2].upgradeBaseAcquisition).toMatchObject({ kind: 'owned', startLevel: 10 });
    });

    test('a bought base that still wins leaves the craft from your own copy listed beside it', () => {
        own(BASE, 10);
        game.prices[BASE + ':10'] = { ask: 60 * M, bid: 26 * M };
        game.prices[BASE + ':8'] = { ask: M, bid: M };
        const value = watch();
        expect(rows(value).craft).toMatchObject({ label: 'Craft from +8, enhance', chosen: true });
        expect(rows(value).ownCraft).toMatchObject({ label: 'Craft from your +10', cash: 20 * M, chosen: false });
        expect(rows(value).ownCraft.real).toBeGreaterThan(rows(value).craft.real);
        expect(card().querySelector('[data-route-table]').textContent).toContain('Craft from your +10');
    });

    test('a dearer copy enhanced is weighed at no less than your lower one sells for; shown figures stay', () => {
        // A +6 asking under what the held +5 sells for, and needing less enhancing
        own(TARGET, 5);
        game.prices[TARGET + ':5'] = { ask: 60 * M, bid: 30 * M };
        game.prices[TARGET + ':6'] = { ask: 21 * M, bid: 10 * M };
        game.actions['/actions/refine'].inputItems[0].count = 500;
        game.enhanceStep = M;
        const route = tableRow('enhance');
        expect(route).toMatchObject({ baseAcquisition: 'buy', fromLevel: 6 });
        expect(route.gross).toBe(22 * M);
        expect(route.counted).toBeGreaterThan(route.gross);
        expect(route.real).toBe(route.gross);
        expect(rows(watch()).lower.cash).toBe(22 * M);
        expect(rows(watch()).lower).toMatchObject({ chosen: true, real: route.real });
    });

    test('a piece nobody lists: the run from the held copy reads the table price, and a craft may beat it', () => {
        delete game.prices[TARGET + ':7'];
        own(TARGET, 2);
        game.prices[TARGET + ':2'] = { ask: 0, bid: 5 * M };
        expect(watch()).toMatchObject({ enhancing: true, route: 'lower', cost: 50 * M });
        expect(watch().realCost).toBeCloseTo(tableRow('enhance').real, 6);
        expect(rows(watch()).enhance).toBeUndefined();
        game.prices[BASE + ':10'] = { ask: 20 * M, bid: 10 * M };
        expect(watch()).toMatchObject({ enhancing: true, route: 'craft', cost: 40 * M });
        expect(card().textContent).toContain('Craft from +10');
    });

    test('your own worn copy: enhancing it sells nothing', () => {
        delete game.prices[TARGET + ':7'];
        const worn = { itemHrid: TARGET, enhancementLevel: 5, itemLocationHrid: '/item_locations/main_hand' };
        game.inventory.push(worn);
        game.equipment.set('/item_locations/main_hand', worn);
        game.prices[TARGET + ':5'] = { ask: 0, bid: 100 * M };
        expect(watch()).toMatchObject({ enhancing: true, route: 'enhance', cost: 20 * M, realCost: 20 * M });
        expect(card().querySelector('[data-average-note]')).not.toBeNull();
    });

    test('without the simulator library the card is as it was', () => {
        game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
        delete window.Toolasha.Sim;
        expect(watch().route).toBe('buy');
        expect(Object.keys(rows(watch()))).toEqual(['buy', 'mirror']);
    });

    test.each([
        // An older build changes `route`/`craft` and leaves `lock` as it was
        ['re-pinned to Buy', { route: 'buy' }, 'buy'],
        ['unpinned', {}, null],
        ['left on the locked route', { route: 'craft', craft: 'locked' }, 'craft'],
        ['left and put back by an older build', { route: 'craft', craft: true }, 'craft'],
    ])('a stored lock read back %s counts only with its own pin', async (_label, pins, pin) => {
        own(BASE, 10);
        game.prices[BASE + ':10'] = { ask: 60 * M, bid: 26 * M };
        const lock = { route: 'craft', owned: true, level: 10, had: {}, base: 1 };
        resetEquipmentSavings();
        game.stored = { targets: { [`${TARGET}::6`]: { itemHrid: TARGET, enhancementLevel: 6, ...pins, lock } } };
        for (const handler of game.gameListeners.character_initialized) handler();
        const read = () => watchedTargets().find((target) => target.enhancementLevel === 6);
        await vi.waitFor(() => expect(read()).toBeTruthy());
        expect(read()).toMatchObject({ pin, lock: pins.craft === 'locked' ? lock : null });
    });

    describe('locking a method', () => {
        const chip = () => card().querySelector('[data-target-route]');
        const row = (id) => card().querySelector(`[data-route-row="${id}"]`);
        const steps = () => card().querySelector('[data-route-steps]');
        const next = () => [...steps().querySelectorAll('button')].find((el) => el.textContent.startsWith('Next:'));
        const stored = () => savingsTargets()[0];
        const drop = (itemHrid) => (game.inventory = game.inventory.filter((item) => item.itemHrid !== itemHrid));
        // A bought +8 wins; the held +10 is listed beside it
        const ownAndBought = () => {
            own(BASE, 10);
            game.prices[BASE + ':10'] = { ask: 60 * M, bid: 26 * M };
            game.prices[BASE + ':8'] = { ask: M, bid: M };
        };
        const lockOwn = () => {
            ownAndBought();
            row('ownCraft').click();
        };
        const changed = () => {
            for (const handler of game.gameListeners.items_updated) handler();
        };
        const order = (itemHrid, enhancementLevel, filled) =>
            (game.listings = [
                {
                    isSell: false,
                    itemHrid,
                    enhancementLevel,
                    orderQuantity: 1,
                    filledQuantity: filled,
                    unclaimedItemCount: filled,
                    status: `/market_listing_status/${filled ? 'filled' : 'active'}`,
                },
            ]);

        // The record has to have been read back before anything is recorded on it
        beforeEach(async () => {
            game.listings = [];
            for (const handler of game.gameListeners.character_initialized) handler();
            await vi.waitFor(() => expect(savingsLoadedFor('char1')).toBe(true));
            // Cards an earlier test left in the record
            for (const target of savingsTargets()) {
                if (target.enhancementLevel !== 7) unwatchTarget(target.itemHrid, target.enhancementLevel);
            }
        });

        test('pressing a row locks that copy, and pressing it again goes back to Auto', () => {
            lockOwn();
            expect(stored()).toMatchObject({
                route: 'craft',
                craft: 'locked',
                lock: { route: 'craft', owned: true, level: 10, had: {}, base: 1 },
            });
            expect(watch()).toMatchObject({ route: 'craft', cost: 20 * M, upgradeBaseLevel: 10 });
            expect(chip().textContent).toBe('Locked: Craft from your +10');
            expect(row('ownCraft').getAttribute('aria-pressed')).toBe('true');

            row('ownCraft').click();
            expect(stored().lock).toBeUndefined();
            expect(stored().route).toBeUndefined();
            expect(chip().textContent).toBe('Auto: Craft');
        });

        test('a bought copy stays at the locked level when another gets cheaper', () => {
            ownAndBought();
            row('craft').click();
            game.prices[BASE + ':8'] = { ask: 500 * M, bid: M };
            game.prices[BASE + ':9'] = { ask: M, bid: M };
            expect(watch()).toMatchObject({ pin: 'craft', inForce: true, upgradeBaseLevel: 8 });
        });

        test('a held copy that is gone is said, and the lock stays', () => {
            lockOwn();
            drop(BASE);
            expect(watch()).toMatchObject({ pin: 'craft', inForce: false });
            expect(card().textContent).toContain('needs your Plain Spear +10, which you no longer have');
            expect(chip().textContent).toBe('Locked: Craft from your +10');
            expect(steps()).toBeNull();
            expect(stored().lock).toMatchObject({ level: 10 });
        });

        test('once the craft is made the card moves to enhancing what landed', () => {
            lockOwn();
            drop(BASE);
            own(TARGET, 2);
            expect(watch()).toMatchObject({ craftMade: true, route: 'lower' });
            expect(steps().textContent).toContain('Craft: made');
            next().click();
            expect(game.enhanceOpens).toHaveLength(1);
        });

        test('a bought base that arrives is the same row, and counts as bought', () => {
            game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
            row('craft').click();
            own(BASE, 10);
            expect(watch()).toMatchObject({ pin: 'craft', inForce: true, upgradeBaseAcquisition: { kind: 'owned' } });
            expect(watch().routes.filter((route) => route.locked)).toHaveLength(1);
            expect(watch().routes.filter((route) => route.id.startsWith('locked'))).toEqual([]);
            expect(steps().textContent).toContain('Craft with your Plain Spear +10');
        });

        test('a target got beside an untouched base is not a craft made', () => {
            lockOwn();
            own(TARGET, 3);
            expect(watch()).toMatchObject({ craftMade: false, route: 'craft', inForce: true });
        });

        test('the steps open the shopping while short, then the craft, naming a loadout on the copy', () => {
            game.actionOpens = [];
            window.Toolasha.Combat = {
                loadoutSnapshot: {
                    getAllSnapshots: () => [{ name: 'Range', equipment: [{ itemHrid: BASE, enhancementLevel: 10 }] }],
                },
            };
            lockOwn();
            expect(steps().textContent).toContain('Shard 0/20');
            next().click();
            expect(game.bills.at(-1)[2].upgradeBaseAcquisition).toMatchObject({ kind: 'owned', startLevel: 10 });
            expect(game.actionOpens).toEqual([]);

            own(SHARD, 0, { count: 20 });
            equipmentSavingsPanel.render();
            expect(steps().textContent).toContain('Used by your Range loadout.');
            next().click();
            expect(game.actionOpens).toEqual(['/actions/refine']);
        });

        test('pressing Missing Mats on an Auto card locks what it was showing', async () => {
            game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
            await clickBill();
            expect(stored().lock).toMatchObject({ route: 'craft', owned: false, level: 10 });
            expect(equipmentSavingsPanel.panel.querySelector('[data-target-route]').textContent).toBe(
                'Locked: Craft from a +10'
            );
            chip().click();
            expect(stored().lock).toBeUndefined();
        });

        describe('holding what a locked card needs', () => {
            const CARD = `equipmentWatch:${TARGET}::7`;
            const RECORD = 'equipmentSavings_char1';
            const held = (owner = CARD) =>
                allReservations()[owner]?.lines.map((line) => [line.itemHrid, line.enhancementLevel || 0, line.count]);
            const ledgerWrites = () => game.writes.filter(({ key }) => key.startsWith('inventoryReservationLedger'));
            const settle = () => vi.advanceTimersByTimeAsync(6000);
            const bagMoved = async () => {
                changed();
                await settle();
            };
            const MATS = [
                [BASE, 10, 1],
                [SHARD, 0, 20],
            ];

            beforeEach(async () => {
                vi.useFakeTimers();
                _resetReservations();
                game.disk = new Map();
                game.holding = true;
                own(SHARD, 0, { count: 1200 });
            });
            afterEach(async () => {
                game.holding = false;
                for (const target of savingsTargets()) unwatchTarget(target.itemHrid, target.enhancementLevel);
                await settle();
                game.disk = null;
                game.who = null;
                vi.useRealTimers();
            });

            test.each([
                ['a craft from a held +10', lockOwn, MATS],
                [
                    'one of three held +10s',
                    () => {
                        lockOwn();
                        own(BASE, 10, { count: 2 });
                    },
                    MATS,
                ],
                [
                    'a craft from a +10 still to buy, nothing in the bag',
                    () => {
                        game.inventory = [{ itemHrid: '/items/coin', count: 5, itemLocationHrid: BAG }];
                        game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
                        row('craft').click();
                    },
                    MATS,
                ],
                [
                    'the copy an enhancing run starts from',
                    () => {
                        own(TARGET, 4);
                        game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
                        setRoutePin(TARGET, 7, 'lower', { owned: true, level: 4 });
                    },
                    [[TARGET, 4, 1]],
                ],
                ['a piece to buy', () => setRoutePin(TARGET, 7, 'buy'), undefined],
                [
                    'a mirror from a held +6 and a bought +5',
                    () => {
                        const mirror = '/items/philosophers_mirror';
                        game.details[mirror] = { name: "Philosopher's Mirror" };
                        game.prices[mirror + ':0'] = { ask: 5 * M, bid: 4 * M };
                        game.prices[TARGET + ':5'] = { ask: 10 * M, bid: 9 * M };
                        game.prices[TARGET + ':6'] = { ask: 20 * M, bid: 18 * M };
                        own(TARGET, 6, { count: 3 });
                        setRoutePin(TARGET, 7, 'mirror');
                    },
                    [
                        ['/items/philosophers_mirror', 0, 1],
                        [TARGET, 5, 1],
                        [TARGET, 6, 1],
                    ],
                ],
                [
                    'a held +0 enhanced all the way',
                    () => {
                        own(TARGET, 0);
                        game.prices[TARGET + ':0'] = { ask: 60 * M, bid: 50 * M };
                        setRoutePin(TARGET, 7, 'lower', { owned: true, level: 0 });
                    },
                    [[TARGET, 0, 1]],
                ],
            ])(
                '%s: only the amount needed, and the card does not count it against itself',
                async (_label, lock, lines) => {
                    lock();
                    await settle();
                    expect(held()).toEqual(lines);
                    const writes = ledgerWrites().length;
                    expect(writes).toBe(lines ? 1 : 0);
                    expect(watch()).toMatchObject({ inForce: true });
                    await bagMoved();
                    expect(held()).toEqual(lines);
                    expect(ledgerWrites()).toHaveLength(writes);
                    if (lines === MATS) {
                        expect(reservedElsewhere(SHARD)).toBe(20);
                        expect(allReservations()[CARD].label).toBe('Refined Spear +7 (Equipment Watch)');
                    }
                }
            );

            test('two cards on one copy: each holds its shards, the first holds the copy, both stay in force', async () => {
                watchTarget(TARGET, 6);
                ownAndBought();
                for (const level of [6, 7]) setRoutePin(TARGET, level, 'craft', { owned: true, level: 10 });
                await settle();
                const other = `equipmentWatch:${TARGET}::6`;
                expect(reservedElsewhere(SHARD)).toBe(40);
                expect(reservedElsewhere(BASE, 10)).toBe(1);
                const before = [held(), held(other)];
                expect(watchedTargets().map((target) => target.inForce)).toEqual([true, true]);
                await bagMoved();
                expect([held(), held(other)]).toEqual(before);

                // 30 for two bills of 20: the first on the list has its 20, the next what that leaves
                game.inventory.find((item) => item.itemHrid === SHARD).count = 30;
                await bagMoved();
                expect(card().textContent).toContain('Shard 10/20');
                expect(card().textContent.match(/Shard 20\/20/g)).toHaveLength(1);
            });

            describe('cards sharing a part crafted for them', () => {
                const INGOT = '/items/ingot';
                const ids = (levels) => levels.map((level) => `equipmentWatch:${TARGET}::${level}`);
                const claimed = (levels) =>
                    ids(levels).map((owner) =>
                        Object.fromEntries(
                            (held(owner) || [])
                                .filter(([hrid]) => hrid === INGOT || hrid === RAW)
                                .map(([hrid, , count]) => [hrid, count])
                        )
                    );
                const stock = (itemHrid, count) => {
                    drop(itemHrid);
                    if (count) own(itemHrid, 0, { count });
                };
                const recount = async () => {
                    settingChangeCallbacks.inventoryReservations.forEach((callback) => callback(true));
                    await settle();
                };

                beforeEach(() => {
                    game.details[INGOT] = { name: 'Ingot', isTradable: true };
                    const craft = (name, inputHrid, count, outputHrid) => ({
                        hrid: `/actions/${name}`,
                        name,
                        type: '/action_types/crafting',
                        levelRequirement: { skillHrid: '/skills/crafting', level: 1 },
                        inputItems: [{ itemHrid: inputHrid, count }],
                        outputItems: [{ itemHrid: outputHrid, count: 1 }],
                    });
                    game.actions['/actions/plain'] = craft('plain', INGOT, 10, BASE);
                    game.actions['/actions/ingot'] = craft('ingot', RAW, 1, INGOT);
                    game.prices[BASE + ':0'] = { ask: 60 * M, bid: 50 * M };
                    game.prices[INGOT + ':0'] = { ask: 9 * M, bid: 9 * M };
                    game.prices[RAW + ':0'] = { ask: 100_000, bid: 100_000 };
                });

                const first = { [INGOT]: 10 };
                const later = { [RAW]: 10 };
                test.each([
                    ['two, enough for one', [7, 6], 10, [first, later]],
                    ['three, enough for one', [7, 6, 5], 10, [first, later, later]],
                    ['two, enough for one and a half', [7, 6], 15, [first, { [INGOT]: 5, [RAW]: 5 }]],
                    ['two, enough for both until it drops', [7, 6], 20, [first, first], 10, [first, later]],
                ])(
                    '%s: the claims settle in one count and stay',
                    async (_label, levels, count, lines, dropsTo, after) => {
                        game.holding = false;
                        for (const level of levels) {
                            if (level !== 7) watchTarget(TARGET, level);
                            setRoutePin(TARGET, level, 'craft', { owned: false, level: 0, crafted: true });
                        }
                        stock(INGOT, count);
                        stock(RAW, 10);
                        await settle();
                        game.holding = true;
                        for (const [stocked, expected] of [[count, lines], ...(after ? [[dropsTo, after]] : [])]) {
                            stock(INGOT, stocked);
                            await bagMoved();
                            await recount();
                            expect(watchedTargets().every((target) => target.inForce)).toBe(true);
                            expect(claimed(levels)).toEqual(expected);
                            const writes = ledgerWrites().length;
                            for (let again = 0; again < 3; again++) {
                                await recount();
                                expect(claimed(levels)).toEqual(expected);
                            }
                            expect(ledgerWrites()).toHaveLength(writes);
                        }
                        // One write for the first count, and one more where the stock moved
                        expect(ledgerWrites()).toHaveLength(after ? 2 : 1);
                    }
                );
            });

            test('a lock whose save was refused is claimed for once the save lands', async () => {
                watchTarget(TARGET, 6);
                await settle();
                game.refuse = true;
                lockOwn();
                await settle();
                expect(held()).toBeUndefined();
                game.refuse = false;
                game.land();
                await vi.advanceTimersByTimeAsync(60_000);
                expect(held()).toEqual(MATS);
            });

            test.each([
                ['the price of a part goes', () => delete game.prices[SHARD + ':0']],
                ['the bag has not loaded', () => (game.inventory = [])],
                ['its copy is not found', () => drop(BASE)],
                [
                    'another tab still has it locked',
                    () => {
                        const disk = structuredClone(game.disk.get(RECORD));
                        // The other tab's save lands after this one's
                        const set = game.disk.set.bind(game.disk);
                        game.disk.set = (key, value) => set(key, key === RECORD ? disk : value);
                        unwatchTarget(TARGET, 7);
                    },
                ],
            ])('the claim stays when %s', async (_label, change) => {
                lockOwn();
                await settle();
                expect(held()).toEqual(MATS);
                change();
                await bagMoved();
                expect(held()).toEqual(MATS);
            });

            test.each([
                ['the card is unlocked', () => setRoutePin(TARGET, 7, null)],
                ['the target is removed', () => unwatchTarget(TARGET, 7)],
                [
                    'the piece is made',
                    () => {
                        drop(BASE);
                        own(TARGET, 7);
                    },
                ],
                [
                    'the card is unlocked while the setting is off',
                    async () => {
                        game.holding = false;
                        setRoutePin(TARGET, 7, null);
                        await settle();
                        game.holding = true;
                    },
                ],
            ])('the claim goes when %s', async (_label, change) => {
                lockOwn();
                await settle();
                expect(held()).toEqual(MATS);
                await change();
                await bagMoved();
                expect(held()).toBeUndefined();
            });

            test('a card another tab unlocked is not claimed for again', async () => {
                game.holding = false;
                lockOwn();
                await settle();
                const record = structuredClone(game.disk.get(RECORD));
                for (const target of Object.values(record.targets)) {
                    delete target.lock;
                    delete target.route;
                    delete target.craft;
                }
                game.disk.set(RECORD, record);
                game.holding = true;
                await bagMoved();
                settingChangeCallbacks.inventoryReservations.forEach((callback) => callback(true));
                await settle();
                expect(held()).toBeUndefined();

                // And it is not asked about for ever
                const get = vi.spyOn(game.disk, 'get');
                await vi.advanceTimersByTimeAsync(300_000);
                expect(get).not.toHaveBeenCalled();
            });

            test('a card another tab locked another way keeps the claim made for that way', async () => {
                lockOwn();
                await settle();
                expect(held()).toEqual(MATS);
                // The newer choice is on disk with its claim; this tab is then left with an older one, to buy it
                const disk = structuredClone(game.disk.get(RECORD));
                const set = game.disk.set.bind(game.disk);
                game.disk.set = (key, value) => set(key, key === RECORD ? disk : value);
                setRoutePin(TARGET, 7, 'buy');
                await bagMoved();
                expect(held()).toEqual(MATS);
            });

            test('a count under way when the character changes writes nothing for the next one', async () => {
                // The next character has the same piece locked, so only who asked tells the two apart
                game.holding = false;
                lockOwn();
                await settle();
                game.disk.set('equipmentSavings_char2', structuredClone(game.disk.get(RECORD)));
                _resetReservations();
                game.holding = true;
                settingChangeCallbacks.inventoryReservations.forEach((callback) => callback(true));
                // The count has started and waits for its turn to cost the card
                vi.advanceTimersToNextTimer();
                game.who = 'char2';
                await settle();
                expect(ledgerWrites()).toEqual([]);
            });

            test('the card says its items are not held, and the button holds them', async () => {
                game.holding = false;
                lockOwn();
                await settle();
                expect(card().textContent).toContain('Its items are not being held.');
                press('Hold them');
                await settle();
                expect(held()).toEqual(MATS);
                expect(card().textContent).not.toContain('Its items are not being held.');
            });
        });

        const lockLower = (owned) => {
            game.prices[TARGET + ':4'] = { ask: 60 * M, bid: 50 * M };
            if (owned) own(TARGET, 4);
            setRoutePin(TARGET, 7, 'lower', { owned, level: 4 });
            // A press is seen at once
            changed();
        };
        const lose = (level) =>
            (game.inventory = game.inventory.filter(
                (item) => !(item.itemHrid === TARGET && item.enhancementLevel === level)
            ));
        const notMade = () => expect(watch()).toMatchObject({ craftMade: false });
        const made = () => expect(watch()).toMatchObject({ craftMade: true });
        const says = (...texts) => {
            for (const text of texts) expect(card().textContent).toContain(text);
        };
        const neverSays = (...texts) => {
            for (const text of texts) expect(card().textContent).not.toContain(text);
        };

        test.each([
            [
                'a +1 appearing does not take over a bought +4 lock',
                () => {
                    lockLower(false);
                    own(TARGET, 1);
                    says('Buy: Refined Spear +4 0/1');
                    neverSays('enhance your +1', 'Enhance your +1');
                },
            ],
            [
                'a sold +4 is not replaced by a +1',
                () => {
                    own(TARGET, 1);
                    lockLower(true);
                    lose(4);
                    says('that copy is gone (sold or listed)');
                    expect(steps()).toBeNull();
                },
            ],
            [
                'a +4 enhanced to +5 is followed and said',
                () => {
                    lockLower(true);
                    lose(4);
                    own(TARGET, 5);
                    says('Locked on your +4; counted from your +5.', 'Enhance your +5 to +7');
                },
            ],
            [
                'a material the plan crafts is a craft step, not a purchase',
                () => {
                    game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
                    game.prices[RAW + ':0'] = { ask: 100_000, bid: 100_000 };
                    game.skills.find((skill) => skill.skillHrid === '/skills/crafting').level = 100;
                    row('craft').click();
                    says('Audit raw shard 0/40', 'Craft 20 \u00d7 Shard first');
                    neverSays('Shard 0/20');
                },
            ],
            [
                'an item that is input and base is one line',
                () => {
                    game.actions['/actions/refine'].inputItems.push({ itemHrid: BASE, count: 1 });
                    game.prices[BASE + ':0'] = { ask: 60 * M, bid: 50 * M };
                    own(BASE, 0);
                    row('craft').click();
                    says('Plain Spear 1/2');
                    expect(steps().textContent.match(/Plain Spear \d/g)).toHaveLength(1);
                },
            ],
            [
                'made stays made when another base is got',
                () => {
                    lockOwn();
                    drop(BASE);
                    own(TARGET, 2);
                    changed();
                    own(BASE, 10);
                    made();
                    says('Enhance your +2 to +7');
                    neverSays('Craft with your');
                },
            ],
            [
                'a bought base seen and then used is a craft made',
                () => {
                    game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
                    row('craft').click();
                    own(BASE, 10);
                    changed();
                    drop(BASE);
                    own(TARGET, 2);
                    made();
                },
            ],
            [
                'a target beside an untouched base is unclear and asks for no base',
                () => {
                    lockOwn();
                    own(TARGET, 3);
                    notMade();
                    says('Not clear it is this craft', 'Craft with your Plain Spear +10', 'Next: buy Shard');
                },
            ],
            [
                'canceling a listing of a target is not a craft',
                () => {
                    own(TARGET, 3, { itemLocationHrid: '/item_locations/market_listing' });
                    lockOwn();
                    drop(BASE);
                    lose(3);
                    lose(3);
                    game.inventory.push({ itemHrid: TARGET, enhancementLevel: 3, count: 1, itemLocationHrid: BAG });
                    notMade();
                },
            ],
            [
                'a spare sold beside the craft does not hide it',
                () => {
                    own(TARGET, 3);
                    lockOwn();
                    lose(3);
                    changed();
                    drop(BASE);
                    own(TARGET, 2);
                    made();
                },
            ],
            [
                'one craft is claimed by one of two cards',
                () => {
                    watchTarget(TARGET, 6);
                    own(BASE, 10, { count: 2 });
                    for (const level of [6, 7]) setRoutePin(TARGET, level, 'craft', { owned: true, level: 10 });
                    drop(BASE);
                    own(BASE, 10);
                    own(TARGET, 2);
                    const claimed = () => watchedTargets().filter((target) => target.craftMade);
                    expect(claimed()).toHaveLength(1);
                    for (const level of [3, 0]) {
                        game.inventory.find((item) => item.itemHrid === TARGET).enhancementLevel = level;
                        changed();
                        expect(claimed()).toHaveLength(1);
                    }
                },
            ],
            [
                'a bought +4 lock keeps buying with a +5 already held',
                () => {
                    own(TARGET, 5);
                    lockLower(false);
                    says('Buy: Refined Spear +4 0/1');
                    neverSays('Enhance your +5');
                },
            ],
            [
                'a bought +4 lock does not take the +4 already held',
                () => {
                    own(TARGET, 4);
                    lockLower(false);
                    says('Buy: Refined Spear +4 0/1');
                    neverSays('Enhance your +4');
                },
            ],
            [
                'a bought +4 lock does not take a locked +4 either',
                () => {
                    own(TARGET, 4);
                    game.locked = new Set([`${TARGET}:4`]);
                    lockLower(false);
                    says('Buy: Refined Spear +4 0/1');
                    neverSays('Enhance your +4');
                    game.locked = null;
                },
            ],
            [
                'a spare enhanced is not a craft, even once the base is sold',
                () => {
                    own(TARGET, 2);
                    lockOwn();
                    game.inventory.find((item) => item.itemHrid === TARGET).enhancementLevel = 3;
                    changed();
                    neverSays('Not clear');
                    says('Craft with your Plain Spear +10');
                    drop(BASE);
                    notMade();
                    says('Not clear it is this craft');
                },
            ],
            [
                'a second card on a base still to buy does not see one by itself',
                () => {
                    game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
                    watchTarget(TARGET, 6);
                    for (const level of [6, 7]) setRoutePin(TARGET, level, 'craft', { owned: false, level: 10 });
                    own(BASE, 10);
                    changed();
                    drop(BASE);
                    own(TARGET, 2);
                    changed();
                    changed();
                    const locks = savingsTargets().map((target) => target.lock);
                    expect(locks.map((lock) => [lock.base, Boolean(lock.seen)]).sort()).toEqual([
                        [0, false],
                        [0, true],
                    ]);
                },
            ],
            [
                'made, then the copy listed, names no copy it does not hold',
                () => {
                    lockOwn();
                    drop(BASE);
                    own(TARGET, 2);
                    changed();
                    game.inventory.find((item) => item.itemHrid === TARGET).itemLocationHrid =
                        '/item_locations/market_listing';
                    made();
                    says('that copy is gone', 'Counted along Craft');
                    neverSays('Enhance your +', '+0 or better');
                },
            ],
            [
                'made, with a higher locked copy in the bag, enhances the usable one',
                () => {
                    lockOwn();
                    drop(BASE);
                    own(TARGET, 2);
                    changed();
                    own(TARGET, 5);
                    game.locked = new Set([`${TARGET}:5`]);
                    says('Enhance your +2 to +7');
                    neverSays('Unlock to start again');
                    game.locked = null;
                },
            ],
            [
                'a crafted input held prints no negative zero',
                () => {
                    game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
                    game.prices[RAW + ':0'] = { ask: 100_000, bid: 100_000 };
                    game.skills.find((skill) => skill.skillHrid === '/skills/crafting').level = 100;
                    row('craft').click();
                    own(SHARD, 0, { count: 20 });
                    own(BASE, 10);
                    equipmentSavingsPanel.render();
                    neverSays('-0');
                },
            ],
            [
                'a crafted input already held leaves the final craft next',
                () => {
                    game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
                    game.prices[RAW + ':0'] = { ask: 100_000, bid: 100_000 };
                    game.skills.find((skill) => skill.skillHrid === '/skills/crafting').level = 100;
                    row('craft').click();
                    own(SHARD, 0, { count: 20 });
                    own(BASE, 10);
                    equipmentSavingsPanel.render();
                    neverSays('Craft 20 \u00d7 Shard first', 'Craft 0 \u00d7');
                    says('Next: craft Refined Spear');
                },
            ],
            [
                'the finished piece reads as done, not as a lost copy',
                () => {
                    lockOwn();
                    drop(BASE);
                    own(TARGET, 2);
                    changed();
                    game.inventory.find((item) => item.itemHrid === TARGET).enhancementLevel = 7;
                    changed();
                    equipmentSavingsPanel.render();
                    neverSays('no longer have', 'Unlock to start again', 'Next:');
                },
            ],
            [
                'the finished lower copy reads as done',
                () => {
                    lockLower(true);
                    game.inventory.find((item) => item.itemHrid === TARGET).enhancementLevel = 7;
                    changed();
                    equipmentSavingsPanel.render();
                    neverSays('no longer have', 'Unlock to start again', 'Next:');
                },
            ],
            [
                'a material promised to the queue says so',
                () => {
                    game.actions['/actions/other'] = {
                        ...game.actions['/actions/refine'],
                        hrid: '/actions/other',
                        upgradeItemHrid: '',
                        inputItems: [{ itemHrid: SHARD, count: 20 }],
                        outputItems: [{ itemHrid: RAW, count: 1 }],
                    };
                    own(SHARD, 0, { count: 20 });
                    game.queue = [{ actionHrid: '/actions/other', hasMaxCount: true, maxCount: 1, currentCount: 0 }];
                    lockOwn();
                    says('(20 reserved)');
                },
            ],
            [
                'a bought copy not yet collected is not bought again',
                () => {
                    lockLower(false);
                    order(TARGET, 4, 1);
                    neverSays('Next: buy');
                    says('Buy: Refined Spear +4 1/1');
                },
            ],
            [
                'an ordered copy is not ordered again',
                () => {
                    setRoutePin(TARGET, 7, 'buy');
                    order(TARGET, 7, 0);
                    says('Refined Spear +7 0/1 (1 ordered)');
                    neverSays('Next: buy');
                },
            ],
        ])('%s', (_label, run) => run());

        // One attempt: the copy leaves its level and turns up at another, in one update
        const attempt = (from, to) => {
            game.inventory = game.inventory.filter(
                (item) => !(item.itemHrid === TARGET && item.enhancementLevel === from)
            );
            if (to !== null) own(TARGET, to);
            changed();
            equipmentSavingsPanel.render();
        };
        const saved = () => game.writes.filter((write) => String(write.key).startsWith('equipmentSavings')).length;

        test.each([
            ['a copy locked in hand', () => lockLower(true), 0],
            [
                'a copy bought for the lock',
                () => {
                    lockLower(false);
                    own(TARGET, 4);
                    changed();
                },
                0,
            ],
            [
                'the copy a locked craft made',
                () => {
                    lockOwn();
                    drop(BASE);
                    own(TARGET, 4);
                    changed();
                },
                0,
            ],
        ])('%s is followed up and down the run', async (_label, start, writes) => {
            start();
            await new Promise((resolve) => setTimeout(resolve, 0));
            const before = saved();
            expect(before).toBeGreaterThan(0);
            let at = 4;
            for (const level of [5, 4, 3, 0, 1, 2, 3, 4, 5, 6, 0]) {
                attempt(at, level);
                at = level;
                expect(card().textContent).toContain(`Enhance your +${level} to +7`);
                neverSays('no longer', 'Next: buy', 'Not clear');
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(saved() - before).toBe(writes);
            attempt(at, 7);
            says('Reached');
        });

        test('a run protected by +0 copies of the piece is followed to the end', () => {
            own(TARGET, 0, { count: 3 });
            lockLower(true);
            const spare = () => game.inventory.find((item) => item.itemHrid === TARGET && item.count > 1);
            attempt(4, 5);
            const atFive = watch().cost;
            spare().count = 2;
            attempt(5, 4);
            says('Enhance your +4 to +7');
            game.inventory = game.inventory.filter((item) => item.itemHrid !== TARGET || item.enhancementLevel !== 4);
            spare().count = 3;
            changed();
            equipmentSavingsPanel.render();
            says('Enhance your +0 to +7');
            neverSays('no longer');
            expect(watch().cost).toBeGreaterThan(atFive);
        });

        test('a spare enhanced after the locked copy is sold does not stand in for it', () => {
            own(TARGET, 1);
            lockLower(true);
            lose(4);
            changed();
            attempt(1, 2);
            says('that copy is gone');
            neverSays('Enhance your +2');
        });

        test('a followed copy that leaves with no level gained is gone', () => {
            own(TARGET, 1);
            lockLower(true);
            attempt(4, 3);
            attempt(3, null);
            says('that copy is gone');
        });

        test('a base enhanced first still records the craft and goes on to enhance', () => {
            game.prices[BASE + ':8'] = { ask: 30 * M, bid: 26 * M };
            own(BASE, 8);
            setRoutePin(TARGET, 7, 'craft', { owned: true, level: 8, enhance: true });
            drop(BASE);
            own(BASE, 10);
            changed();
            notMade();
            drop(BASE);
            own(TARGET, 2);
            changed();
            made();
            says('Enhance your +2 to +7', 'Next: enhance your +2');
        });

        const crafting = (raw) => {
            game.prices[BASE + ':10'] = { ask: 100 * M, bid: 90 * M };
            game.prices[RAW + ':0'] = { ask: 100_000, bid: 100_000 };
            game.skills.find((skill) => skill.skillHrid === '/skills/crafting').level = 100;
            row('craft').click();
            if (raw) own(RAW, 0, { count: raw });
            // Everything else short is on order
            game.listings = [
                [RAW, 0, 40 - raw],
                [BASE, 10, 1],
            ]
                .filter(([, , quantity]) => quantity > 0)
                .map(([itemHrid, enhancementLevel, quantity]) => ({
                    isSell: false,
                    itemHrid,
                    enhancementLevel,
                    orderQuantity: quantity,
                    filledQuantity: 0,
                    status: '/market_listing_status/active',
                }));
        };

        test.each([
            [
                'a craft route with the craft-first materials held opens that craft',
                () => crafting(40),
                'Next: craft 20 \u00d7 Shard',
            ],
            [
                'a craft route with nothing to do waits by name',
                () => crafting(0),
                'Waiting for your orders: Plain Spear +10, Audit raw shard',
            ],
            [
                'a buy route waits by name',
                () => {
                    setRoutePin(TARGET, 7, 'buy');
                    order(TARGET, 7, 0);
                },
                'Waiting for your orders: Refined Spear +7',
            ],
            [
                'a lower-copy route waits by name',
                () => {
                    lockLower(false);
                    order(TARGET, 4, 0);
                },
                'Waiting for your orders: Refined Spear +4',
            ],
        ])('with everything on order, %s', (_label, start, shown) => {
            start();
            equipmentSavingsPanel.render();
            neverSays('Next: buy');
            expect(steps().textContent).toContain(shown);
        });

        // A reload reads the record into new lock objects, so nothing followed is left
        const reload = () => {
            const lock = stored().lock;
            setRoutePin(TARGET, 7, stored().route, structuredClone(lock));
            equipmentSavingsPanel.render();
        };

        test.each([
            [
                'a spare enhanced up to the bought level has arrived, whatever else was used',
                () => {
                    own(TARGET, 3);
                    own(TARGET, 2);
                    lockLower(false);
                    lose(2);
                    lose(3);
                    own(TARGET, 4);
                    changed();
                    equipmentSavingsPanel.render();
                    says('Enhance your +4 to +7');
                    neverSays('Next: buy');
                },
            ],
            [
                'the enhance button stays at +5 and above',
                () => {
                    lockLower(true);
                    for (const [from, to] of [
                        [4, 5],
                        [5, 6],
                    ]) {
                        attempt(from, to);
                        says(`Next: enhance your +${to}`);
                    }
                },
            ],
            [
                'a reload that cannot tell the copy neither buys again nor calls it gone',
                () => {
                    own(TARGET, 0, { count: 3 });
                    lockLower(true);
                    game.inventory = game.inventory.filter(
                        (item) => item.itemHrid !== TARGET || item.enhancementLevel !== 4
                    );
                    reload();
                    says('Enhance your copy to +7', 'Not clear which copy is yours after the reload');
                    neverSays('gone', 'Next: buy', 'Buy +4 0/1');
                    const spare = game.inventory.find((item) => item.itemHrid === TARGET);
                    spare.count = 2;
                    attempt(-1, 1);
                    says('Enhance your +1 to +7');
                },
            ],
            [
                'a followed copy listed beside a better one is not replaced by it',
                () => {
                    own(TARGET, 6);
                    lockLower(true);
                    game.inventory.find(
                        (item) => item.itemHrid === TARGET && item.enhancementLevel === 4
                    ).itemLocationHrid = '/item_locations/market_listing';
                    changed();
                    equipmentSavingsPanel.render();
                    says('that copy is gone', 'Unlock');
                    neverSays('Enhance your +6', 'Your +6, enhance is locked');
                    expect(watch().inForce).toBe(false);
                },
            ],
            [
                'a followed copy sold beside a better one is not replaced by it',
                () => {
                    own(TARGET, 6);
                    lockLower(true);
                    attempt(4, null);
                    says('that copy is gone');
                    neverSays('Enhance your +6');
                },
            ],
            [
                'a made craft follows the copy that landed, not a better one held before',
                () => {
                    own(TARGET, 5);
                    lockOwn();
                    drop(BASE);
                    own(TARGET, 2);
                    changed();
                    equipmentSavingsPanel.render();
                    says('Enhance your +2 to +7');
                    attempt(2, 1);
                    says('Enhance your +1 to +7');
                    neverSays('Enhance your +5');
                },
            ],
        ])('%s', (_label, run) => run());

        test.each([
            [
                'made',
                () => {
                    own(TARGET, 5);
                    lockOwn();
                    drop(BASE);
                    own(TARGET, 2);
                    changed();
                },
            ],
            [
                'bought',
                () => {
                    own(TARGET, 5);
                    lockLower(false);
                    own(TARGET, 4);
                    changed();
                    attempt(4, 2);
                },
            ],
        ])('a %s copy is what the card is counted along at every level, beside a better one', (_label, start) => {
            start();
            let at = 2;
            for (const level of [1, 0, 1]) {
                attempt(at, level);
                at = level;
                says(`Enhance your +${level} to +7`);
                expect(watch()).toMatchObject({ inForce: true });
                neverSays('meanwhile', 'cannot be priced');
            }
        });

        test.each([
            ['listed at the locked level', true],
            ['with nobody selling that level', false],
        ])('an untold copy is costed as enhancing only, %s', (_label, priced) => {
            own(TARGET, 0, { count: 3 });
            lockLower(true);
            if (!priced) delete game.prices[TARGET + ':4'];
            game.inventory = game.inventory.filter((item) => item.itemHrid !== TARGET || item.enhancementLevel !== 4);
            game.actionOpens = [];
            reload();
            expect(watch()).toMatchObject({ inForce: true });
            expect(watch().cost).toBeLessThan(60 * M);
            neverSays('meanwhile');
            next().click();
            expect(game.actionOpens).toEqual(['/actions/enhancing/enhance']);
        });

        test('after a reload a copy held before the craft is not taken for the made one', () => {
            own(TARGET, 2);
            lockOwn();
            drop(BASE);
            game.inventory.find((item) => item.itemHrid === TARGET).count = 2;
            changed();
            const spare = game.inventory.find((item) => item.itemHrid === TARGET);
            spare.count = 1;
            own(TARGET, 3);
            reload();
            says('Enhance your +3 to +7');
        });

        test('a route row keeps the keyboard across a redraw, and the answered lock is a copy', () => {
            lockOwn();
            row('ownCraft').focus();
            equipmentSavingsPanel.render();
            expect(document.activeElement.dataset.routeRow).toBe('ownCraft');
            savingsTargets()[0].lock.level = 1;
            expect(stored().lock.level).toBe(10);
        });
    });
});
