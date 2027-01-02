/**
 * @vitest-environment happy-dom
 *
 * Equipment Savings, built rather than reasoned about.
 *
 * The arithmetic is tested in `utils/equipment-savings.test.js`. What only
 * building the panel catches is that it finds the piece a target would replace —
 * which needs the equipment map's **item location** key derived from the
 * target's **equipment type**, two different strings that look interchangeable.
 * Get it wrong and nothing throws: every upgrade silently costs full price.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { resetSpriteSheetCache } from '../../utils/overlay-format.js';
import performanceMonitor from '../../utils/performance-monitor.js';

const game = vi.hoisted(() => ({
    inventory: [],
    equipment: new Map(),
    testServer: true,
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
        getSkills: () => game.skills || null,
        getActionDrinkSlots: () => game.drinks,
        getEquipment: () => game.equipment,
        getItemDetails: (hrid) => game.details[hrid],
        getActionDetails: (hrid) => game.actions[hrid],
        getCurrentActions: () => [],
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
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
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
        getSetting: () => false,
        onSettingChange: (key, callback) => {
            (settingChangeCallbacks[key] ||= []).push(callback);
        },
        onAnySettingChange: (callback) => {
            (settingChangeCallbacks['*'] ||= []).push(callback);
            return () => {};
        },
        offSettingChange: (key, callback) => {
            if (!settingChangeCallbacks[key]) return;
            settingChangeCallbacks[key] = settingChangeCallbacks[key].filter((cb) => cb !== callback);
        },
        getSettingValue: (key) =>
            key === 'profitCalc_patientTickBuy' || key === 'profitCalc_patientTickSell'
                ? game.patientTick?.[key] === true
                : key === 'profitCalc_pricingMode'
                  ? game.profitMode
                  : key === 'equipmentWatch_routePreference'
                    ? (game.routePreference ?? 'auto')
                    : 'full',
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
        tryGet: async () =>
            game.unreadable
                ? null
                : game.stored
                  ? { found: true, value: structuredClone(game.stored) }
                  : { found: false, value: null },
        // A write's fold runs against what is stored, as IndexedDB does inside the write's own transaction
        set: async (key, value, _store, _immediate, options = {}) => {
            const stored = game.stored ? structuredClone(game.stored) : undefined;
            const next = options.fold ? options.fold(stored, value) : value;
            game.writes.push({ key, value: next ?? value });
            return true;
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
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => game.testServer,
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
    getCustomPrice: () => null,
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
    // The profit resolver's book read: a one-sided quote fills the other side
    getItemPriceInfo: (hrid) => {
        if (game.customBuy?.[hrid] !== undefined) return { price: game.customBuy[hrid], source: 'custom' };
        const quote = game.prices[`${hrid}:0`];
        const price = quote?.ask > 0 ? quote.ask : quote?.bid > 0 ? quote.bid : null;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
    getItemPrices: (hrid, level = 0) => game.prices[`${hrid}:${level}`] || null,
    // The shared pricing rules fall back to a production cost when a book has
    // neither side, and that walk prices the recipe's inputs through here
    getItemPrice: (hrid, { mode = 'ask' } = {}) => game.prices[`${hrid}:0`]?.[mode] || 0,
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
    equipmentSavingsPanel,
    watchTarget,
    costFigureTitle,
    unwatchTarget,
    isTargeted,
    watchedTargets,
    everything,
    coinsHeld,
    setNoSell,
    selectTarget,
    incomePerDay,
    incomeEstimate,
    trendPerDay,
    toggleCrafting,
    cycleTargetNoSell,
    toggleLaddering,
    isLaddering,
    enhancementCost,
    upgradeBaseCost,
    upgradeBaseRoute,
    mirrorBuildRoute,
    setRoutePin,
    setLadder,
    routePin,
    resetEquipmentSavings,
    setLocked,
    watchAbility,
    unwatchAbility,
    watchedAbilityGoals,
    abilityBookCost,
    abilityChoices,
    watchHouse,
    unwatchHouse,
    watchedHouseGoals,
    houseUpgradeCost,
    houseChoices,
    houseRoomLevels,
    default: equipmentSavings,
} = await import('./equipment-savings-row.js');
const { flushSavingsWrites, resetAbilityGoals } = await import('../../utils/equipment-savings.js');

beforeEach(() => {
    game.testServer = true;
    resetSpriteSheetCache();
    game.skills = [];
    game.drinks = [];
    game.customVersion = 0;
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
        '/items/plain_spear': {
            name: 'Plain Spear',
            isTradable: true,
            equipmentDetail: { type: '/equipment_types/main_hand' },
        },
        '/items/shard': { name: 'Shard', isTradable: true },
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
/** A crafting planner that answers each of a recipe's materials on its own */
const plannerOf = (planOne) => ({
    planListCrafts: (roots, options) =>
        roots.map(([itemHrid, quantity]) => ({ quantity, ...planOne(itemHrid, quantity, options) })),
});
const FAILED = 'could not be drawn';

describe('costing a target', () => {
    test('the piece it replaces is found through the slot, not the name', () => {
        // 100M to buy, less 38.4M (40M bid after 4% tax) for the sword being worn
        watchTarget('/items/holy_sword');
        const [target] = watchedTargets();

        expect(target.worn?.itemHrid).toBe('/items/cheese_sword');
        expect(target.cost).toBe(61_600_000);
    });

    test('the trade-in is the worn piece bid after the market sell tax', () => {
        watchTarget('/items/holy_sword');
        const [target] = watchedTargets();

        // 40M bid, 4% tax: 38.4M reaches the player, not 40M
        expect(target.worn.bid).toBe(38_400_000);
        expect(target.cost).toBe(100_000_000 - 38_400_000);
    });

    test('the trade-in is floored to whole coins, as the game floors a per-unit sale', () => {
        game.prices['/items/cheese_sword:0'] = { ask: 45_000_000, bid: 101 };
        watchTarget('/items/holy_sword');
        const [target] = watchedTargets();

        // 101 at 4% tax is 96.96: the game pays 96
        expect(target.worn.bid).toBe(96);
        expect(target.cost).toBe(100_000_000 - 96);
    });

    test('the vendor price stands in when it beats the bid after tax', () => {
        game.details['/items/cheese_sword'].sellPrice = 100;
        game.prices['/items/cheese_sword:0'] = { ask: 45_000_000, bid: 101 };
        watchTarget('/items/holy_sword');
        // 101 nets 96 after tax, but the vendor pays 100 flat
        expect(watchedTargets()[0].worn.bid).toBe(100);
    });

    test('the after-tax bid stays when it beats the vendor price', () => {
        game.details['/items/cheese_sword'].sellPrice = 100;
        game.prices['/items/cheese_sword:0'] = { ask: 45_000_000, bid: 200 };
        watchTarget('/items/holy_sword');
        expect(watchedTargets()[0].worn.bid).toBe(192);
    });

    test('an enhanced worn piece cannot be vendored, so its bid stands', () => {
        game.details['/items/cheese_sword'].sellPrice = 100;
        game.equipment = new Map([
            ['/item_locations/main_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 3 }],
        ]);
        game.prices['/items/cheese_sword:3'] = { ask: 45_000_000, bid: 101 };
        watchTarget('/items/holy_sword');
        expect(watchedTargets()[0].worn.bid).toBe(96);
    });

    test('a two-handed target is netted against the one-handed weapon being replaced', () => {
        game.details['/items/war_bow'] = { name: 'War Bow', equipmentDetail: { type: '/equipment_types/two_hand' } };
        game.prices['/items/war_bow:0'] = { ask: 100_000_000, bid: 90_000_000 };
        watchTarget('/items/war_bow');
        const [target] = watchedTargets();
        expect(target.worn.itemHrid).toBe('/items/cheese_sword');
        expect(target.cost).toBe(100_000_000 - 38_400_000);
    });

    test('a two-handed target also credits the off-hand it displaces, by the same rule', () => {
        game.details['/items/war_bow'] = { name: 'War Bow', equipmentDetail: { type: '/equipment_types/two_hand' } };
        game.prices['/items/war_bow:0'] = { ask: 100_000_000, bid: 90_000_000 };
        game.equipment = new Map([
            ['/item_locations/main_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 0 }],
            ['/item_locations/off_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 0 }],
        ]);
        watchTarget('/items/war_bow');
        const [target] = watchedTargets();
        // The sword in each hand is sold: the main hand's 38.4M, and the same piece in the off-hand
        expect(target.cost).toBe(100_000_000 - 2 * 38_400_000);
        expect(target.worn.offHandName).toBeTruthy();
        expect(costFigureTitle(target)).toContain(' and ');
    });

    test('a one-handed target never credits the off-hand', () => {
        game.equipment = new Map([
            ['/item_locations/main_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 0 }],
            ['/item_locations/off_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 0 }],
        ]);
        watchTarget('/items/holy_sword');
        expect(watchedTargets()[0].cost).toBe(game.prices['/items/holy_sword:0'].ask - 38_400_000);
    });

    test('a one-handed target is netted against the two-handed weapon being replaced', () => {
        game.details['/items/war_bow'] = { name: 'War Bow', equipmentDetail: { type: '/equipment_types/two_hand' } };
        game.prices['/items/war_bow:0'] = { ask: 100_000_000, bid: 90_000_000 };
        game.equipment = new Map([['/item_locations/two_hand', { itemHrid: '/items/war_bow', enhancementLevel: 0 }]]);
        watchTarget('/items/holy_sword');
        expect(watchedTargets()[0].cost).toBe(100_000_000 - 86_400_000);
    });

    test('a goal for a piece you now hold at the level wanted is reached, not still costed', () => {
        game.inventory.push({
            itemHrid: '/items/holy_sword',
            enhancementLevel: 0,
            count: 1,
            itemLocationHrid: '/item_locations/inventory',
        });
        watchTarget('/items/holy_sword');
        const [target] = watchedTargets();

        expect(target.done).toBe(true);
        expect(target.cost).toBe(0);
        expect(target.affordable).toBe(true);
        expect(everything().cost).toBe(0);
    });

    test('the card for a piece already held offers no routes or anything to buy', () => {
        game.inventory.push({
            itemHrid: '/items/holy_sword',
            enhancementLevel: 0,
            count: 1,
            itemLocationHrid: '/item_locations/inventory',
        });
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        const panel = equipmentSavingsPanel.panel;
        expect(text()).toContain('Reached');
        expect(panel.querySelector('[data-target-route], [data-route-table], [data-target-sell]')).toBeNull();
        expect(text()).not.toMatch(/Ask Price:|Difference:|Missing Mats/);
        const titles = [...panel.querySelectorAll('[title]')].map((el) => el.title).join('\n');
        expect(titles).toContain('there is nothing left to buy');
        expect(titles).not.toMatch(/\d[KMB]? to (buy|enhance|craft)|Mirror build/);
    });

    // A level nobody sells takes the enhancing route, which has titles of its own
    test('a held enhanced piece reads as reached, with no run or price left in its hover', () => {
        game.inventory.push({
            itemHrid: '/items/holy_sword',
            enhancementLevel: 15,
            count: 1,
            itemLocationHrid: '/item_locations/inventory',
        });
        watchTarget('/items/holy_sword', 15);
        equipmentSavingsPanel.show();

        const [target] = watchedTargets();
        expect(target.done).toBe(true);
        expect(costFigureTitle(target)).toBe('You have this, so there is nothing left to buy.');
        expect(equipmentSavingsPanel.panel.querySelector('[data-target-route]')).toBeNull();
        expect(text()).not.toMatch(/Difference:|Enhancement Cost/);
    });

    test('a copy below the level wanted, or one listed on the market, is not reached', () => {
        game.inventory.push(
            {
                itemHrid: '/items/holy_sword',
                enhancementLevel: 3,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
            {
                itemHrid: '/items/holy_sword',
                enhancementLevel: 9,
                count: 1,
                itemLocationHrid: '/item_locations/market_listing',
            }
        );
        watchTarget('/items/holy_sword', 5);

        expect(watchedTargets()[0].done).toBe(false);
    });

    test('an empty slot has nothing to trade in', () => {
        watchTarget('/items/rough_boots');
        expect(watchedTargets()[0].cost).toBe(5_000_000);
    });

    test('no-sell pays the full ask', () => {
        watchTarget('/items/holy_sword');
        setNoSell(true);
        expect(watchedTargets()[0].cost).toBe(100_000_000);
    });

    test('the cost hover only claims a trade-in while the old piece is being sold', () => {
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();
        const hover = () =>
            [...equipmentSavingsPanel.panel.querySelectorAll('[title]')]
                .map((node) => node.title)
                .find((title) => title.includes('to buy'));

        expect(hover()).toContain('less');

        setNoSell(true);
        equipmentSavingsPanel.render();
        // Keep old gear: the card counts the full ask, so the hover cannot say it is netted off
        expect(watchedTargets()[0].cost).toBe(100_000_000);
        expect(hover()).not.toContain('less');
        expect(hover()).toContain('Keeping your');
    });

    test('a net figure is not said to have the sale still to come off, nor a worn piece sold to enhance it', () => {
        const worn = { itemHrid: '/items/cheese_sword', name: 'Cheese Sword', bid: 5_000_000 };
        const base = { itemHrid: '/items/holy_sword', cost: 20_000_000, ask: 0, worn, noSell: false, mode: 'direct' };

        const craft = costFigureTitle({ ...base, route: 'craft', crafted: true });
        expect(craft).toContain('to craft it from its materials, after selling your Cheese Sword');
        expect(craft).not.toContain('less');
        expect(costFigureTitle({ ...base, route: 'enhance', enhancing: true })).toContain('after selling');

        const own = { ...base, route: 'enhance', enhancing: true, worn: { ...worn, itemHrid: base.itemHrid } };
        expect(costFigureTitle(own)).not.toContain('selling');
        expect(costFigureTitle({ ...base, route: 'craft', crafted: true, wornConsumed: true })).not.toContain(
            'selling'
        );
    });

    test('an unpriced target is unknown rather than affordable', () => {
        // Zero cost would report it as already bought, which is the most
        // misleading thing this could say
        game.prices = {};
        watchTarget('/items/holy_sword');

        const [target] = watchedTargets();
        expect(target.cost).toBeNull();
        expect(target.affordable).toBe(false);
    });
});

describe('timing the pricing pass', () => {
    const rowsOf = () => [...performanceMonitor.measurements.keys()].filter((n) => n.startsWith('overlayRow:'));

    beforeEach(() => {
        performanceMonitor.reset();
        performanceMonitor.enabled = false;
    });

    afterEach(() => {
        performanceMonitor.enabled = false;
        performanceMonitor.reset();
    });

    test('with the monitor on, each part of the pass has a row; with it off, none and no clock is read', () => {
        watchTarget('/items/holy_sword');
        watchTarget('/items/refined_spear');

        const now = vi.spyOn(performance, 'now');
        const off = everything();
        expect(rowsOf()).toEqual([]);
        expect(now).not.toHaveBeenCalled();
        now.mockRestore();

        performanceMonitor.enabled = true;
        const on = everything();

        const rows = rowsOf();
        for (const part of ['watchedAbilityGoals', 'watchedHouseGoals', 'wornRivalOf', 'incomeEstimate']) {
            expect(rows).toContain(`overlayRow:equipmentWatch:${part}`);
        }
        // The rows describe the render, they do not change it
        expect(on).toEqual(off);
        // Parts of the tile's row, so stall suspects do not name the same time twice
        expect(performanceMonitor.detailMetrics.has('overlayRow:equipmentWatch:wornRivalOf')).toBe(true);
    });

    test('outside a pass nothing is recorded, so another row calling the same helpers is not mislabeled', () => {
        watchTarget('/items/holy_sword');
        performanceMonitor.enabled = true;

        watchedAbilityGoals();

        expect(rowsOf()).toEqual([]);
    });
});

describe('cleanup on a character switch', () => {
    test('empties targets and goals synchronously, before reload() has had a chance to run', async () => {
        // The overlay panel re-initializes and starts redrawing on its 1s
        // timer as soon as character_switching fires — well before this
        // feature's own reload() (bound to character_initialized /
        // character_switched) finishes its async read of the new
        // character's savings record. Without a synchronous reset here, the
        // equipmentWatch tile would show the outgoing character's gear
        // target (or ability/house goal) under the incoming character's
        // name for that gap.
        watchTarget('/items/holy_sword');
        await watchAbility('/abilities/fierce_aura', 46);
        await watchHouse('/house_rooms/mystical_study', 5);
        expect(watchedTargets().length).toBeGreaterThan(0);
        expect(watchedAbilityGoals().length).toBeGreaterThan(0);
        expect(watchedHouseGoals().length).toBeGreaterThan(0);

        equipmentSavings.cleanup();

        expect(watchedTargets()).toEqual([]);
        expect(watchedAbilityGoals()).toEqual([]);
        expect(watchedHouseGoals()).toEqual([]);
        const plan = everything();
        expect(plan.targets).toEqual([]);
        expect(plan.abilities).toEqual([]);
        expect(plan.houses).toEqual([]);
    });

    test('does not re-register the menu button setting listener on every switch', () => {
        // initialize()/cleanup() run in a pair on every character switch (see
        // core/feature-registry.js). `config.onSettingChange` has no dedupe of
        // its own, so a cleanup() that forgot to unregister what initialize()
        // just added would leave one more copy of the same callback in the
        // registry after every switch — each one firing (and re-running
        // applyMenuButtonSetting's DOM work) on every future toggle of the
        // setting, forever.
        const key = 'equipmentSavings_menuButton';
        const before = (settingChangeCallbacks[key] || []).length;

        equipmentSavings.initialize();
        equipmentSavings.cleanup();
        equipmentSavings.initialize();
        equipmentSavings.cleanup();
        equipmentSavings.initialize();
        equipmentSavings.cleanup();

        expect((settingChangeCallbacks[key] || []).length).toBe(before);
    });
});

describe('the whole list', () => {
    test('everything is the sum, against your coins', () => {
        watchTarget('/items/holy_sword');
        watchTarget('/items/rough_boots');

        const plan = everything();
        expect(plan.cost).toBe(66_600_000);
        expect(plan.affordable).toBe(false);
        expect(plan.needed).toBe(6_600_000);
    });

    test('coins come off the character rather than out of net worth', () => {
        expect(coinsHeld()).toBe(60_000_000);
    });

    test('only coins in the inventory count, not every coin row the game has', () => {
        // An unfiltered read picked up a listing's row and reported fifty-one
        // trillion, which made everything affordable
        expect(coinsHeld()).not.toBe(51_000_000_000_000);
    });

    test('no income measured means no arrival time rather than never', () => {
        // Genuinely short: with nothing left to save the answer is zero seconds
        // whatever the income, which is not the case being tested
        watchTarget('/items/holy_sword');
        watchTarget('/items/rough_boots');

        expect(everything().needed).toBeGreaterThan(0);
        expect(everything().seconds).toBeNull();
    });
});

describe('the panel renders', () => {
    test('an empty list is the slots inviting one', () => {
        // The invitation is the slot itself, so there is nothing to explain
        equipmentSavingsPanel.show();

        expect(text()).toContain('Click to watch');
        expect(text()).not.toContain(FAILED);
    });

    test('locked with nothing watched says where to go', () => {
        // The slots are hidden there, so the invitation has to be words
        equipmentSavingsPanel.show();
        equipmentSavingsPanel.panel.querySelector('[data-lock-toggle]').click();

        expect(text()).toContain('Nothing being saved for');
        expect(text()).not.toContain(FAILED);
    });

    test('a target draws with its cost and the Everything row', () => {
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        expect(text()).toContain('Holy Sword');
        expect(text()).toContain('Everything');
        expect(text()).not.toContain(FAILED);
    });

    test('an affordable target says so rather than showing a shortfall', () => {
        watchTarget('/items/rough_boots');
        equipmentSavingsPanel.show();

        expect(text()).toContain('Affordable');
    });

    test('the No Sell switch re-costs the list', () => {
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        equipmentSavingsPanel.panel.querySelector('[data-toggle="No Sell"]').click();

        expect(watchedTargets()[0].cost).toBe(100_000_000);
        expect(text()).not.toContain(FAILED);
    });

    test('the eye moves which target the header carries', () => {
        watchTarget('/items/holy_sword');
        watchTarget('/items/rough_boots');
        equipmentSavingsPanel.show();

        equipmentSavingsPanel.panel.querySelector('[data-watch-eye="/items/rough_boots"]').click();
        // The headline is the first thing in the body, so the watched one leads
        expect(equipmentSavingsPanel.panel.textContent.indexOf('Rough Boots')).toBeLessThan(
            equipmentSavingsPanel.panel.textContent.indexOf('Holy Sword')
        );
    });

    test('market orders count towards what you can spend, until they do not', () => {
        watchTarget('/items/holy_sword');
        const withOrders = everything().needed;

        equipmentSavingsPanel.show();
        equipmentSavingsPanel.panel.querySelector('[data-toggle="Market Value"]').click();

        // No orders in the fixture, so the figure holds either way — what is
        // being pinned is that the switch does not throw and does re-cost
        expect(everything().needed).toBe(withOrders);
        expect(text()).not.toContain(FAILED);
    });

    test('removing a target takes it off the list', () => {
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        equipmentSavingsPanel.panel.querySelector('[data-remove-target]').click();
        expect(watchedTargets()).toEqual([]);
    });

    test('it draws before the market has answered', () => {
        game.prices = {};
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
    });
});

/** The panel opens unlocked, so a slot interaction only needs it open */
const unlock = () => equipmentSavingsPanel.show();

/** Unlock, open the picker under a slot, and hand back its list */
const openPicker = (slot = 'main_hand') => {
    unlock();
    equipmentSavingsPanel.panel.querySelector(`[data-watch-slot="${slot}"]`).click();
    return equipmentSavingsPanel.panel.querySelector('[data-pick-item]');
};

describe('lock and edit', () => {
    test('the slots are what it opens on', () => {
        // EWatch's own resting state. Hiding them behind a button hides the only
        // way to add anything, which is the panel's whole point.
        equipmentSavingsPanel.show();
        expect(text()).toContain('Main Hand:');
    });

    test('locked lists only what is being saved for', () => {
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();
        equipmentSavingsPanel.panel.querySelector('[data-lock-toggle]').click();

        expect(text()).toContain('Holy Sword');
        expect(text()).not.toContain('Main Hand:');
        expect(text()).toContain('Everything');
    });

    test('the button names what pressing it does', () => {
        equipmentSavingsPanel.show();
        const button = () => equipmentSavingsPanel.panel.querySelector('[data-lock-toggle]');

        expect(button().textContent).toBe('Lock');
        button().click();
        expect(button().textContent).toBe('Edit');
    });

    test('locking closes any picker that was open', () => {
        openPicker('feet');
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-item]')).toBeTruthy();

        equipmentSavingsPanel.panel.querySelector('[data-lock-toggle]').click();
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-item]')).toBeNull();
    });
});

describe('the slot layout', () => {
    test('every slot gets a section, watched or not', () => {
        // A slot with nothing on it still says what is in it and invites a
        // target, which a list of only your targets cannot do
        unlock();

        expect(text()).toContain('Main Hand:');
        expect(text()).toContain('Charm:');
        expect(text()).toContain('Cheese Sword');
    });

    test('a belt gets its own section and shows what is worn in it', () => {
        game.details['/items/large_talisman_belt'] = {
            name: 'Large Talisman Belt',
            equipmentDetail: { type: '/equipment_types/belt' },
        };
        game.equipment.set('/item_locations/belt', { itemHrid: '/items/large_talisman_belt', enhancementLevel: 2 });
        unlock();

        expect(text()).toContain('Belt:');
        expect(text()).toContain('Large Talisman Belt +2');
    });

    test('a live server has the Belt section too', () => {
        game.testServer = false;
        unlock();

        expect(text()).toContain('Belt:');
    });

    test('a two-handed weapon gets its own section, with what is worn in it', () => {
        game.details['/items/war_bow'] = { name: 'War Bow', equipmentDetail: { type: '/equipment_types/two_hand' } };
        game.equipment.set('/item_locations/two_hand', { itemHrid: '/items/war_bow', enhancementLevel: 3 });
        equipmentSavingsPanel.show();

        const section = equipmentSavingsPanel.panel.querySelector('[data-slot="two_hand"]');
        expect(section?.textContent).toContain('War Bow +3');
        expect(section.querySelector('[data-watch-slot="two_hand"]')).toBeTruthy();
    });

    test('off the test server a watched belt target still shows', () => {
        game.testServer = false;
        game.details['/items/large_talisman_belt'] = {
            name: 'Large Talisman Belt',
            equipmentDetail: { type: '/equipment_types/belt' },
        };
        watchTarget('/items/large_talisman_belt');
        unlock();

        expect(text()).toContain('Large Talisman Belt');
    });

    test('an empty slot reads as empty rather than as missing', () => {
        unlock();
        expect(text()).toContain('Empty');
    });

    test('a watched target sits under the slot it would fill', () => {
        watchTarget('/items/holy_sword');
        unlock();

        expect(equipmentSavingsPanel.panel.querySelector('[data-slot="main_hand"]').textContent).toContain(
            'Holy Sword'
        );
        expect(equipmentSavingsPanel.panel.querySelector('[data-slot="feet"]').textContent).not.toContain('Holy Sword');
    });

    test('a watched target shows its ask and what the swap actually costs', () => {
        watchTarget('/items/holy_sword');
        unlock();

        expect(text()).toContain('Ask Price:');
        expect(text()).toContain('Difference:');
        expect(text()).not.toContain(FAILED);
    });
});

describe('the tool slots', () => {
    const ALEMBIC = '/items/celestial_alembic';
    const find = (selector) => equipmentSavingsPanel.panel.querySelectorAll(selector);

    test('fold under the other slots, open while one is watched and take a +10 from the picker', () => {
        game.details[ALEMBIC] = {
            name: 'Celestial Alembic',
            equipmentDetail: { type: '/equipment_types/alchemy_tool' },
        };
        game.details['/items/holy_alembic'] = {
            name: 'Holy Alembic',
            equipmentDetail: { type: '/equipment_types/alchemy_tool' },
        };
        game.equipment.set('/item_locations/alchemy_tool', {
            itemHrid: '/items/holy_alembic',
            enhancementLevel: 5,
        });
        game.prices[`${ALEMBIC}:10`] = { ask: 900_000_000, bid: 800_000_000 };
        game.prices['/items/holy_alembic:5'] = { ask: 60_000_000, bid: 50_000_000 };
        setLocked(false);
        equipmentSavingsPanel.show();

        // Nothing watched: folded, with no count
        expect(find('[data-tools-toggle]')[0].getAttribute('aria-expanded')).toBe('false');
        expect(find('[data-watch-slot="alchemy_tool"]')).toHaveLength(0);
        find('[data-tools-toggle]')[0].click();
        find('[data-watch-slot="alchemy_tool"]')[0].click();
        find(`[data-item-hrid="${ALEMBIC}"]`)[0].click();
        find('[data-pick-level="10"]')[0].click();
        find('[data-pick-add]')[0].click();

        expect(isTargeted(ALEMBIC, 10)).toBe(true);
        expect(find(`[data-remove-target="${ALEMBIC}"]`)).toHaveLength(1);
        // Sold to pay for it: the worn tool's bid after tax
        expect(watchedTargets()[0].cost).toBe(900_000_000 - Math.floor(calculatePriceAfterTax(50_000_000)));

        // And the player can still fold it while one is watched
        find('[data-tools-toggle]')[0].click();
        expect(find('[data-tools-toggle]')[0].getAttribute('aria-expanded')).toBe('false');
        expect(find(`[data-remove-target="${ALEMBIC}"]`)).toHaveLength(0);
        expect(text()).not.toContain(FAILED);
    });
});

describe('a stored Crafts choice', () => {
    test('one this build does not know reads as cheapest and survives an edit', async () => {
        game.stored = {
            targets: { '/items/refined_spear': { itemHrid: '/items/refined_spear', craftDepth: 'someday' } },
        };
        for (const handler of game.gameListeners.character_initialized) await handler();
        expect(watchedTargets()[0].craftDepth).toBe('cheapest');

        setNoSell(true);
        await vi.waitFor(() => expect(game.writes.length).toBeGreaterThan(0));
        expect(game.writes.at(-1).value.targets['/items/refined_spear'].craftDepth).toBe('someday');
    });
});

describe('the item picker', () => {
    test('it opens under the slot that asked for it', () => {
        // Not at the top of the panel: the question is "what goes in this slot",
        // and a picker somewhere else makes you carry the slot in your head
        openPicker('feet');

        const feet = equipmentSavingsPanel.panel.querySelector('[data-slot="feet"]');
        expect(feet.querySelector('[data-pick-item]')).toBeTruthy();
        expect(
            equipmentSavingsPanel.panel.querySelector('[data-slot="main_hand"]').querySelector('[data-pick-item]')
        ).toBeNull();
    });

    test('it offers only the pieces that fill that slot', () => {
        openPicker('feet');

        const values = [...equipmentSavingsPanel.panel.querySelectorAll('[data-pick-item] [role="option"]')].map(
            (option) => option.dataset.itemHrid
        );
        expect(values).toContain('/items/rough_boots');
        expect(values).not.toContain('/items/holy_sword');
    });

    test('it is a list box rather than a dropdown', () => {
        // A dropdown over three hundred items is a scroll you cannot see the
        // shape of, and it closes every time anything redraws
        expect(openPicker().getAttribute('role')).toBe('listbox');
    });

    test('clicking the same slot again closes it', () => {
        openPicker('feet');
        equipmentSavingsPanel.panel.querySelector('[data-watch-slot="feet"]').click();

        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-item]')).toBeNull();
    });

    test('picking a piece offers its enhancement levels and prices the choice', () => {
        const list = openPicker();
        list.querySelector('[data-item-hrid="/items/holy_sword"]').click();

        expect(equipmentSavingsPanel.panel.querySelectorAll('[data-pick-level]')).toHaveLength(21);
        expect(text()).toContain('Lowest Ask:');
        expect(text()).not.toContain(FAILED);
    });

    test('watching it adds it at the enhancement that was chosen', () => {
        const list = openPicker();
        list.querySelector('[data-item-hrid="/items/holy_sword"]').click();

        equipmentSavingsPanel.panel.querySelector('[data-pick-level="5"]').click();
        equipmentSavingsPanel.panel.querySelector('[data-pick-add]').click();

        const [target] = watchedTargets();
        expect(target.itemHrid).toBe('/items/holy_sword');
        expect(target.enhancementLevel).toBe(5);
    });

    test('the picker closes once it has been used', () => {
        const list = openPicker();
        list.querySelector('[data-item-hrid="/items/holy_sword"]').click();
        equipmentSavingsPanel.panel.querySelector('[data-pick-add]').click();

        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-item]')).toBeNull();
    });

    test('nothing picked means nothing to watch', () => {
        expect(openPicker().querySelector('[aria-selected="true"]').dataset.itemHrid).toBe('');
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-add]').disabled).toBe(true);
    });
});

describe('Equipment Watch picker artwork and search', () => {
    test('native artwork is selectable and uses the item HRID rather than its name', () => {
        const sprite = document.createElement('div');
        sprite.innerHTML = '<svg><use href="/static/items_sprite.test.svg#cheese_sword"></use></svg>';
        document.body.appendChild(sprite);
        const list = openPicker();
        const option = list.querySelector('[data-item-hrid="/items/holy_sword"]');
        expect(option.querySelector('use').getAttribute('href')).toBe('/static/items_sprite.test.svg#holy_sword');
        expect(option.querySelector('svg').getAttribute('aria-hidden')).toBe('true');
        option.querySelector('use').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(text()).toContain('Lowest Ask:');
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-add]').disabled).toBe(false);
        expect(document.activeElement).toBe(equipmentSavingsPanel.panel.querySelector('[data-pick-level="0"]'));
        sprite.remove();
    });

    test('search and keyboard choice survive pricing redraws and keep nonzero enhancement levels', () => {
        openPicker();
        let search = equipmentSavingsPanel.panel.querySelector('[data-pick-search]');
        search.value = 'holy';
        search.dispatchEvent(new Event('input'));
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        equipmentSavingsPanel.panel
            .querySelector('[data-pick-item]')
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        equipmentSavingsPanel.panel.querySelector('[data-pick-level="5"]').click();
        equipmentSavingsPanel.panel.querySelector('[data-pick-change]').click();
        search = equipmentSavingsPanel.panel.querySelector('[data-pick-search]');
        expect(search.value).toBe('holy');
        const options = equipmentSavingsPanel.panel.querySelectorAll('[role="option"]');
        expect([...options].map((option) => option.dataset.itemHrid)).toEqual(['/items/holy_sword']);
        expect(options[0].getAttribute('aria-selected')).toBe('true');
        equipmentSavingsPanel.panel.querySelector('[data-pick-add]').click();
        expect(document.activeElement).toBe(equipmentSavingsPanel.panel.querySelector('[data-watch-slot="main_hand"]'));
        expect(watchedTargets()[0]).toMatchObject({ itemHrid: '/items/holy_sword', enhancementLevel: 5 });
    });

    test('unknown search does not discard the selection, its cost or enhancement', () => {
        openPicker().querySelector('[data-item-hrid="/items/holy_sword"]').click();
        equipmentSavingsPanel.panel.querySelector('[data-pick-level="5"]').click();
        equipmentSavingsPanel.panel.querySelector('[data-pick-change]').click();
        const search = equipmentSavingsPanel.panel.querySelector('[data-pick-search]');
        search.value = 'nothing matches this';
        search.dispatchEvent(new Event('input'));
        expect(equipmentSavingsPanel.panel.querySelectorAll('[role="option"]')).toHaveLength(0);
        expect(text()).toContain('No matching equipment');
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-add]').disabled).toBe(false);
        equipmentSavingsPanel.render();
        equipmentSavingsPanel.panel.querySelector('[data-pick-add]').click();
        expect(watchedTargets()[0]).toMatchObject({ itemHrid: '/items/holy_sword', enhancementLevel: 5 });
    });

    test('the empty choice clears a selection and unpriced items stay unpriced', () => {
        game.details['/items/unpriced_sword'] = {
            name: 'Unpriced Sword',
            equipmentDetail: { type: '/equipment_types/main_hand' },
        };
        openPicker().querySelector('[data-item-hrid="/items/unpriced_sword"]').click();
        expect(text()).toContain('Nobody is selling this one, and it cannot be reached at the anvil either.');
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-add]').disabled).toBe(false);
        equipmentSavingsPanel.panel.querySelector('[data-pick-change]').click();
        equipmentSavingsPanel.panel.querySelector('[data-item-hrid=""]').click();
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-add]').disabled).toBe(true);
        expect(equipmentSavingsPanel.panel.querySelector('[aria-selected="true"]').dataset.itemHrid).toBe('');
        expect(text()).not.toContain('Nobody is selling this one, and it cannot be reached at the anvil either.');
    });

    test('reopening, switching slots and locking clear a previous search', () => {
        openPicker();
        const search = equipmentSavingsPanel.panel.querySelector('[data-pick-search]');
        search.value = 'holy';
        search.dispatchEvent(new Event('input'));
        equipmentSavingsPanel.panel.querySelector('[data-watch-slot="feet"]').click();
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-search]').value).toBe('');
        expect(equipmentSavingsPanel.panel.querySelector('[data-item-hrid="/items/rough_boots"]')).not.toBeNull();
        equipmentSavingsPanel.panel.querySelector('[data-lock-toggle]').click();
        equipmentSavingsPanel.panel.querySelector('[data-lock-toggle]').click();
        equipmentSavingsPanel.panel.querySelector('[data-watch-slot="main_hand"]').click();
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-search]').value).toBe('');
    });

    test('slot openers have distinct accessible names and expose whether their picker is expanded', () => {
        unlock();
        const opener = (slot) => equipmentSavingsPanel.panel.querySelector(`[data-watch-slot="${slot}"]`);
        expect(opener('main_hand').getAttribute('aria-label')).toBe('Click to watch Main Hand equipment');
        expect(opener('feet').getAttribute('aria-label')).toBe('Click to watch Feet equipment');
        expect(opener('main_hand').getAttribute('aria-expanded')).toBe('false');
        opener('main_hand').click();
        expect(opener('main_hand').getAttribute('aria-expanded')).toBe('true');
        expect(opener('feet').getAttribute('aria-expanded')).toBe('false');
        opener('feet').click();
        expect(opener('main_hand').getAttribute('aria-expanded')).toBe('false');
        expect(opener('feet').getAttribute('aria-expanded')).toBe('true');
        opener('feet').click();
        expect(opener('feet').getAttribute('aria-expanded')).toBe('false');
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-item]')).toBeNull();
    });

    test('the slot opener is a keyboard button and redraws retain the search caret', () => {
        openPicker();
        const opener = equipmentSavingsPanel.panel.querySelector('[data-watch-slot="main_hand"]');
        expect(opener.tagName).toBe('BUTTON');
        const search = equipmentSavingsPanel.panel.querySelector('[data-pick-search]');
        search.value = 'sword';
        search.dispatchEvent(new Event('input'));
        search.focus();
        search.setSelectionRange(1, 3);
        equipmentSavingsPanel.render();
        const rebuilt = equipmentSavingsPanel.panel.querySelector('[data-pick-search]');
        expect(document.activeElement).toBe(rebuilt);
        expect([rebuilt.selectionStart, rebuilt.selectionEnd]).toEqual([1, 3]);
        expect(rebuilt.value).toBe('sword');
    });
});

describe('the pin', () => {
    test('the tile follows the eye rather than always the cheapest', () => {
        // The thing somebody is saving for is often not the cheapest, and a tile
        // that always shows the cheapest cannot be told otherwise
        watchTarget('/items/holy_sword');
        watchTarget('/items/rough_boots');

        const container = document.createElement('div');
        selectTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        expect(everything().targets).toHaveLength(2);
        expect(container).toBeTruthy();
        expect(equipmentSavingsPanel.panel.textContent.indexOf('Holy Sword')).toBeLessThan(
            equipmentSavingsPanel.panel.textContent.indexOf('Rough Boots')
        );
    });

    test('pressing the eye again unpins it', () => {
        watchTarget('/items/holy_sword');
        selectTarget('/items/holy_sword');
        selectTarget('/items/holy_sword');

        equipmentSavingsPanel.show();
        expect(text()).not.toContain(FAILED);
    });
});

describe('income per day', () => {
    /** A collector reading of the shape the real one publishes */
    const withCombat = (durationSeconds, dailyProfit) => {
        window.Toolasha = {
            Combat: {
                combatStatsDataCollector: {
                    getLatestData: () => ({ durationSeconds, players: [{ isCurrentPlayer: true, loot: {} }] }),
                },
                combatStatsCalculator: { calculatePlayerStats: () => ({ dailyProfit }) },
            },
        };
    };

    afterEach(() => {
        delete window.Toolasha;
    });

    test('it reads the duration field the collector actually publishes', () => {
        // Reaching for startTime/endTime, which the collector does not have,
        // made every run zero seconds long and every rate unmeasurable
        withCombat(3600, { ask: 90_000_000, bid: 65_000_000 });
        expect(incomePerDay()).toBe(65_000_000);
    });

    test('daily profit is two figures, not one', () => {
        // Compared as a number it is NaN, so this returned null however long
        // the run had been
        withCombat(3600, { ask: 90_000_000, bid: 65_000_000 });
        setNoSell(true);
        expect(incomePerDay()).toBe(90_000_000);
    });

    test('a run of no length is unmeasurable rather than zero', () => {
        withCombat(0, { ask: 90_000_000, bid: 65_000_000 });
        expect(incomePerDay()).toBeNull();
    });

    test('no combat at all is nothing rather than a crash', () => {
        expect(incomePerDay()).toBeNull();
    });
});

describe('the combat income is priced once, not once per part of the tile', () => {
    // The run's loot is priced by the combat calculator, the dearest read on the tile. One draw asks for the
    // income four times (targets, abilities, houses, totals); a redraw nothing moved asks again for the same
    const tile = () => rowsByKey.get('equipmentWatch');
    let run;
    let calls;
    let daily;

    const draw = () => {
        const container = document.createElement('div');
        tile().render(container);
        return container.textContent;
    };

    beforeEach(() => {
        calls = 0;
        daily = 65_000_000;
        run = { durationSeconds: 3600, players: [{ isCurrentPlayer: true, loot: {} }] };
        window.Toolasha = {
            Combat: {
                combatStatsDataCollector: { getLatestData: () => run },
                combatStatsCalculator: {
                    calculatePlayerStats: () => {
                        calls++;
                        return { dailyProfit: { ask: daily * 2, bid: daily } };
                    },
                },
            },
        };
        watchTarget('/items/holy_sword');
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    test('one draw prices the run once, and an unchanged redraw not at all', () => {
        draw();
        expect(calls).toBe(1);
        draw();
        draw();
        expect(calls).toBe(1);
    });

    test('a price update prices it again and the figure follows', async () => {
        draw();
        daily = 130_000_000;
        game.priceListeners.forEach((handler) => handler());
        draw();
        // The tile prices it over the next tasks
        await vi.waitFor(() => expect(calls).toBe(2));
        expect(incomePerDay()).toBe(130_000_000);
    });

    test('a game event that moves prices or gear prices it again', () => {
        draw();
        daily = 10_000_000;
        (game.gameListeners.items_updated || []).forEach((handler) => handler({}));
        expect(incomePerDay()).toBe(10_000_000);
    });

    test('a setting no feed reports (key pricing mode, drop-luck adjustment) prices it again', () => {
        draw();
        daily = 44_000_000;
        (settingChangeCallbacks['*'] || []).forEach((handler) => handler('profitCalc_keyPricingMode', 'bid'));
        expect(incomePerDay()).toBe(44_000_000);
    });

    test('an input the key cannot see is picked up within a minute', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-01T12:00:10Z'));
            draw();
            daily = 22_000_000; // e.g. a treasure ledger reset: no event, no setting
            vi.setSystemTime(new Date('2026-12-01T12:00:50Z'));
            expect(incomePerDay()).toBe(65_000_000);
            vi.setSystemTime(new Date('2026-12-01T12:01:05Z'));
            expect(incomePerDay()).toBe(22_000_000);
        } finally {
            vi.useRealTimers();
        }
    });

    test('the Combat Profit Tax toggle prices it again', () => {
        let netted = false;
        window.Toolasha.Combat.salesTaxView = { salesTaxNetted: () => netted };
        draw();
        daily = 33_000_000;
        netted = true;
        expect(incomePerDay()).toBe(33_000_000);
    });

    test('openable loot repriced by the expected-value calculator prices it again', () => {
        draw();
        daily = 55_000_000;
        // include cowbells / respect pricing mode: no feed, no game event, only the EV recompute
        (game.gameListeners.expected_value_initialized || []).forEach((handler) => handler({}));
        expect(incomePerDay()).toBe(55_000_000);
    });

    test('a new run, a longer run, the book side, the pricing mode and a custom price each price it again', () => {
        draw();
        expect(calls).toBe(1);

        run = { ...run, players: [{ isCurrentPlayer: true, loot: { a: 1 } }] };
        incomePerDay();
        expect(calls).toBe(2);

        run = { ...run, durationSeconds: 7200 };
        incomePerDay();
        expect(calls).toBe(3);

        setNoSell(true);
        expect(incomePerDay()).toBe(130_000_000);
        expect(calls).toBe(4);

        game.profitMode = 'hybrid';
        incomePerDay();
        expect(calls).toBe(5);

        game.customVersion++;
        incomePerDay();
        expect(calls).toBe(6);
    });

    test('resetting the tile (a character switch) forgets it', () => {
        draw();
        resetEquipmentSavings();
        watchTarget('/items/holy_sword');
        draw();
        expect(calls).toBe(2);
    });

    test('combat stopping is not answered from the cache', () => {
        draw();
        run = null;
        expect(incomePerDay()).toBeNull();
    });
});

const HOUR = 3_600_000;
const T0 = 1_700_000_000_000; // an arbitrary but fixed epoch, for readable offsets

/** Points every 6h across a 48h window, growing by `perHour` coins each hour */
function growthSeries(perHour, hours = 48, step = 6) {
    const points = [];
    for (let h = 0; h <= hours; h += step) points.push({ t: T0 + h * HOUR, total: 500_000_000 + h * perHour });
    return points;
}

describe('the net worth trend', () => {
    test('steady growth gives the per-day rate it was growing at', () => {
        // 2,000,000/hour is 48,000,000/day
        expect(trendPerDay(growthSeries(2_000_000))).toBeCloseTo(48_000_000, 0);
    });

    test('a span under the minimum is unmeasurable rather than a guess from two dots', () => {
        // Four points, but only 3h apart — a real window, just too short
        const points = [0, 1, 2, 3].map((h) => ({ t: T0 + h * HOUR, total: 500_000_000 + h * 2_000_000 }));
        expect(trendPerDay(points)).toBeNull();
    });

    test('fewer than three points is unmeasurable however wide the span', () => {
        expect(trendPerDay([growthSeries(2_000_000)[0], growthSeries(2_000_000).at(-1)])).toBeNull();
    });

    test('a flat net worth reads as roughly nothing, not null', () => {
        expect(trendPerDay(growthSeries(0))).toBeCloseTo(0, 6);
    });

    test('a sell-off dip inside the window still comes out finite and close to the trend', () => {
        const points = growthSeries(2_000_000);
        // A one-off drop in the middle of otherwise steady growth
        points[4] = { ...points[4], total: points[4].total - 500_000_000 };

        const result = trendPerDay(points);
        expect(Number.isFinite(result)).toBe(true);
        // Sane: still a positive rate, and not wildly off the 48,000,000/day
        // the series grows at everywhere but the one dip
        expect(result).toBeGreaterThan(0);
        expect(result).toBeLessThan(150_000_000);
    });

    test('no points at all is unmeasurable', () => {
        expect(trendPerDay([])).toBeNull();
    });
});

describe('income source selection', () => {
    /** A collector reading of the shape the real one publishes */
    const withCombat = (durationSeconds, dailyProfit) => {
        window.Toolasha = {
            Combat: {
                combatStatsDataCollector: {
                    getLatestData: () => ({ durationSeconds, players: [{ isCurrentPlayer: true, loot: {} }] }),
                },
                combatStatsCalculator: { calculatePlayerStats: () => ({ dailyProfit }) },
            },
        };
    };

    afterEach(() => {
        delete window.Toolasha;
    });

    test('combat is read first when it has something to say', () => {
        withCombat(3600, { ask: 90_000_000, bid: 65_000_000 });
        // A trend that would give a very different number, to prove combat wins
        game.networthSeries = () => growthSeries(2_000_000);

        expect(incomeEstimate()).toEqual({ perDay: 65_000_000, source: 'combat' });
    });

    test('the net worth trend stands in once combat has nothing to say', () => {
        game.networthSeries = () => growthSeries(2_000_000);

        const result = incomeEstimate();
        expect(result.source).toBe('networth');
        expect(result.perDay).toBeCloseTo(48_000_000, 0);
    });

    test('nothing measured from either source is null, not a confident zero', () => {
        expect(incomeEstimate()).toEqual({ perDay: null, source: null });
    });

    test('the panel names the trend as its source', () => {
        game.networthSeries = () => growthSeries(2_000_000);
        equipmentSavingsPanel.show();

        expect(text()).toContain(`networth trend, 48h`);
        expect(text()).not.toContain(FAILED);
    });

    test('the panel names combat as its source', () => {
        withCombat(3600, { ask: 90_000_000, bid: 65_000_000 });
        equipmentSavingsPanel.show();

        expect(text()).toContain('combat session');
        expect(text()).not.toContain(FAILED);
    });
});

describe('crafting rather than buying', () => {
    test('a craft is priced at its materials, not the finished piece', () => {
        // A spear you already hold becomes a refined one for the price of the
        // shards — 30M against a 900M ask, which is a different decision
        game.inventory.push({
            itemHrid: '/items/plain_spear',
            itemLocationHrid: '/item_locations/inventory',
            count: 1,
        });
        watchTarget('/items/refined_spear');
        // Auto weighs every route and would craft; the buy route is read by pinning it
        setRoutePin('/items/refined_spear', 0, 'buy');
        expect(watchedTargets()[0].cost).toBe(900_000_000 - 38_400_000);

        toggleCrafting('/items/refined_spear');
        // 30 shards at 1M, less the 40M for the sword being replaced
        expect(watchedTargets()[0].cost).toBe(30_000_000 - 40_000_000 > 0 ? 30_000_000 - 40_000_000 : 0);
    });

    test('a base piece that is only on the auction is not in hand: the craft charges it', () => {
        game.inventory.push({
            itemHrid: '/items/plain_spear',
            itemLocationHrid: '/item_locations/market_listing',
            count: 1,
        });
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');
        const [target] = watchedTargets();

        // 30M of shards plus the 300M spear to buy, less the 38.4M trade-in: not the shards alone
        expect(target.cost).toBe(330_000_000 - 38_400_000);
        expect(target.routes.find((route) => route.id === 'craft').real).toBe(330_000_000 - 38_400_000);
        equipmentSavingsPanel.show();
        expect(text()).toContain('listed on the market');
        expect(text()).not.toContain(FAILED);
    });

    test('a base piece you do not own is counted into the craft', () => {
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');

        // 30M of shards plus the 300M spear, less the 40M bid after 4% tax (38.4M)
        expect(watchedTargets()[0].cost).toBe(330_000_000 - 38_400_000);
    });

    test('the tea takes its cut off the materials', () => {
        // The game's own panel says 88.9 shards where the recipe says 100.
        // Pricing the printed 100 is an eleven per cent overcharge on every
        // craft this card quotes.
        game.artisan = 0.111;
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');

        // 30 shards less 11.1%, at 1M each, plus the 300M spear, less the 40M
        // trade-in
        const shards = 30 * (1 - 0.111) * 1_000_000;
        expect(watchedTargets()[0].cost).toBeCloseTo(shards + 300_000_000 - 38_400_000, 0);
    });

    test('the saving is shown, not just applied', () => {
        // A count that quietly disagrees with the game's panel reads as a bug
        game.artisan = 0.111;
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');
        equipmentSavingsPanel.show();

        expect(text()).toContain('26.7 × Shard');
        expect(text()).toContain('Artisan tea');
        expect(text()).not.toContain(FAILED);
    });

    test('a craft offers to open the marketplace on what it is short of', () => {
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');
        equipmentSavingsPanel.show();

        expect(text()).toContain('Next: buy Shard');
    });

    test('an unpriced ingredient leaves the craft unpriced rather than cheap', () => {
        game.prices['/items/shard:0'] = null;
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');

        // The craft route has no price, so it is never quoted as cheap: the pin falls back to Auto
        const [target] = watchedTargets();
        expect(target.routes.find((route) => route.id === 'craft')).toMatchObject({ cash: null, priced: false });
        expect(target.route).toBe('buy');
        expect(target.cost).toBe(900_000_000 - 38_400_000);
        expect(target.pinNote).toContain('no price');
    });

    test('a piece with no recipe offers no craft switch', () => {
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        expect(equipmentSavingsPanel.panel.querySelector('[data-target-craft="/items/holy_sword"]')).toBeNull();
    });

    test('the recipe is itemised, since one ingredient is usually the expensive one', () => {
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');
        equipmentSavingsPanel.show();

        expect(text()).toContain('Shard');
        expect(text()).toContain('Plain Spear');
        expect(text()).not.toContain(FAILED);
    });
});

describe('selling per target', () => {
    test('a target follows the panel until it is told otherwise', () => {
        watchTarget('/items/holy_sword');
        expect(watchedTargets()[0].cost).toBe(61_600_000);

        setNoSell(true);
        expect(watchedTargets()[0].cost).toBe(100_000_000);
    });

    test('and then keeps its own answer whatever the panel says', () => {
        // The sword being replaced gets sold; the second ring replaces nothing
        watchTarget('/items/holy_sword');
        cycleTargetNoSell('/items/holy_sword'); // always sells

        setNoSell(true);
        expect(watchedTargets()[0].cost).toBe(61_600_000);
    });

    test('cycling three times hands it back to the panel', () => {
        watchTarget('/items/holy_sword');
        cycleTargetNoSell('/items/holy_sword');
        cycleTargetNoSell('/items/holy_sword');
        cycleTargetNoSell('/items/holy_sword');

        setNoSell(true);
        expect(watchedTargets()[0].cost).toBe(100_000_000);
    });
});

describe('the order of the list', () => {
    test('nearest to done leads, and affordable leads that', () => {
        // The sword needs 300M of the 60M held; the spear needs more again.
        // Boots are affordable outright, so they come first.
        game.prices['/items/holy_sword:0'] = { ask: 340_000_000, bid: 300_000_000 };
        watchTarget('/items/holy_sword');
        watchTarget('/items/refined_spear');
        setRoutePin('/items/refined_spear', 0, 'buy');
        watchTarget('/items/rough_boots');

        expect(watchedTargets().map((target) => target.name)).toEqual(['Rough Boots', 'Holy Sword', 'Refined Spear']);
    });

    test('unpriced targets go last, since they have no progress to sort by', () => {
        game.prices['/items/holy_sword:0'] = null;
        watchTarget('/items/holy_sword');
        watchTarget('/items/rough_boots');

        const names = watchedTargets().map((target) => target.name);
        expect(names[names.length - 1]).toBe('Holy Sword');
    });
});

describe('targets nobody is selling at that level', () => {
    beforeEach(() => {
        // Deliberately tradable, with an ask at +0 and nothing above — which is
        // what a cape actually looks like, and what gating this on
        // `isTradable` got wrong: the item is perfectly tradable and the
        // target still has no price
        game.details['/items/sinister_cape'] = {
            name: 'Sinister Cape',
            itemLevel: 70,
            enhancementCosts: [{ itemHrid: '/items/shard', count: 2 }],
            equipmentDetail: { type: '/equipment_types/back' },
        };
        game.prices['/items/sinister_cape:0'] = { ask: 50_000_000, bid: 45_000_000 };
        // One already on your back. The inventory covers worn pieces, which is
        // how the run knows what level to start from.
        game.inventory.push({
            itemHrid: '/items/sinister_cape',
            itemLocationHrid: '/item_locations/back',
            count: 1,
            enhancementLevel: 5,
        });
        game.equipment.set('/item_locations/back', { itemHrid: '/items/sinister_cape', enhancementLevel: 5 });

        window.Toolasha = {
            Utils: {
                enhancementCalculator: {
                    // Protecting costs protections and saves attempts, which is
                    // the whole reason there is a strategy to pick
                    calculateEnhancement: ({ protectFrom }) =>
                        protectFrom > 0 ? { attempts: 40, protectionCount: 5 } : { attempts: 200, protectionCount: 0 },
                },
                enhancementConfig: {
                    // The character's own bench, which is what the `savings` surface resolves
                    // to unless pro rates are on. The simulator's manual settings default to a
                    // fully kitted enhancer nobody here owns.
                    getAutoDetectedParams: () => ({
                        enhancingLevel: 100,
                        toolBonus: 10,
                        teas: { blessed: false },
                        guzzlingBonus: 1,
                    }),
                },
            },
        };
        game.details['/items/mirror_of_protection'] = { name: 'Mirror of Protection', sellPrice: 2_000_000 };
        game.prices['/items/mirror_of_protection:0'] = { ask: 2_000_000, bid: 1_800_000 };
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    test('a cape is priced at the run, not at an ask that does not exist', () => {
        // Protected: 40 attempts × 2 shards at 1M, plus 5 protections at 2M —
        // cheaper than the 400M the unprotected run costs, so that is the one
        // to quote. It is the same cape, so the piece being enhanced is not also traded in: subtracting what
        // it would fetch would have you sell the thing you are about to enhance
        watchTarget('/items/sinister_cape', 7);
        expect(watchedTargets()[0].cost).toBe(40 * 2 * 1_000_000 + 5 * 2_000_000);
    });

    test('it counts from the level already on your back', () => {
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].enhancing).toBe(true);
        expect(watchedTargets()[0].fromLevel).toBe(5);
    });

    test('real cost charges the owned copy an enhance uses up, and Auto still never climbs the ladder', () => {
        // The +5 on your back is worth 1B at the bid. Keeping the old piece, enhancing it gives that sale up
        game.prices['/items/sinister_cape:5'] = { ask: 0, bid: 1_000_000_000 };
        game.details['/items/sinister_cape'].isTradable = true;
        setNoSell(true);
        watchTarget('/items/sinister_cape', 7);
        const target = watchedTargets()[0];
        const run = 40 * 2 * 1_000_000 + 5 * 2_000_000;
        const direct = target.routes.find((route) => route.id === 'enhance');
        const ladder = target.routes.find((route) => route.id === 'ladder');

        // Cash is the run, as it always was; the real cost adds the sale of the +5
        expect(direct.cash).toBe(run);
        expect(direct.real).toBe(run + Math.floor(calculatePriceAfterTax(1_000_000_000)));
        // The ladder starts from a bought +0 and consumes nothing of yours
        expect(ladder.real).toBe(ladder.cash);
        // The ladder is dearer in cash but cheaper in real cost, and Auto still stays on the direct run:
        // it is climbed only when pinned, so no card changes on its own
        expect(ladder.real).toBeLessThan(direct.real);
        expect(target.route).toBe('enhance');
        expect(target.cost).toBe(run);
        setLadder('/items/sinister_cape', 7, true);
        expect(watchedTargets()[0].route).toBe('ladder');
        expect(watchedTargets()[0].cost).toBe(ladder.cash);
    });

    test('a tradable copy with an empty book leaves the enhance unpriced; an untradable one costs nothing', () => {
        // No bid at +5. Tradable: the sale given up is unknown, so the route has no real cost to compare
        game.details['/items/sinister_cape'].isTradable = true;
        // Keeping the old piece: with a sale in the baseline the worn cape's unknown sale would cancel
        setNoSell(true);
        watchTarget('/items/sinister_cape', 7);
        const unknown = watchedTargets()[0].routes.find((route) => route.id === 'enhance');
        expect(unknown).toMatchObject({ real: null, priced: false });

        delete game.details['/items/sinister_cape'].isTradable;
        const known = watchedTargets()[0].routes.find((route) => route.id === 'enhance');
        expect(known.priced).toBe(true);
        expect(known.real).toBe(known.cash);
    });

    test('a pinned ladder stands on its cash when the spare has no bid, with no fallback note', () => {
        game.details['/items/sinister_cape'].isTradable = true;
        game.inventory.push({
            itemHrid: '/items/sinister_cape',
            itemLocationHrid: '/item_locations/inventory',
            count: 1,
            enhancementLevel: 2,
        });
        watchTarget('/items/sinister_cape', 7);
        setLadder('/items/sinister_cape', 7, true);
        const target = watchedTargets()[0];
        const ladder = target.routes.find((route) => route.id === 'ladder');

        // The sale the spare gives up is unknown, so its real cost is; the pin does not need it
        expect(ladder.real).toBeNull();
        expect(target.route).toBe('ladder');
        expect(target.cost).toBe(ladder.cash);
        expect(target.pinNote).toBe('');
    });

    test('with none owned, it buys a base and enhances that', () => {
        game.inventory = game.inventory.filter((item) => item.itemHrid !== '/items/sinister_cape');
        game.equipment.delete('/item_locations/back');
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].fromLevel).toBe(0);
        expect(watchedTargets()[0].cost).toBe(50_000_000 + 40 * 2 * 1_000_000 + 5 * 2_000_000);
    });

    test('a base nobody lists is still priced through the shop that sells it', () => {
        // Capes are drops and shop lines; they are never listed. Reading the
        // market alone says a cape cannot be bought at any price.
        game.inventory = game.inventory.filter((item) => item.itemHrid !== '/items/sinister_cape');
        game.equipment.delete('/item_locations/back');
        game.prices['/items/sinister_cape:0'] = null;
        // The token is valued by the shared shop rule on the sell side; Hybrid values it at the ask, which is
        // what the 5M-a-token figure below is
        game.profitMode = 'hybrid';
        game.shops.shopItemDetailMap = {
            cape: { itemHrid: '/items/sinister_cape', costs: [{ itemHrid: '/items/token', count: 10 }] },
            // What the token is worth: the best coins any line in this shop
            // converts one into
            sword: { itemHrid: '/items/holy_sword', costs: [{ itemHrid: '/items/token', count: 20 }] },
        };
        watchTarget('/items/sinister_cape', 7);

        // 100M for the sword over 20 tokens is 5M a token, so a 10-token cape
        // is 50M
        expect(watchedTargets()[0].cost).toBe(50_000_000 + 40 * 2 * 1_000_000 + 5 * 2_000_000);
    });

    test('a +0 nobody lists is priced through the shop too, less the cape it replaces', () => {
        game.inventory = game.inventory.filter((item) => item.itemHrid !== '/items/sinister_cape');
        game.details['/items/old_cape'] = {
            name: 'Old Cape',
            isTradable: true,
            equipmentDetail: { type: '/equipment_types/back' },
        };
        game.prices['/items/old_cape:2'] = { ask: 12_000_000, bid: 10_000_000 };
        game.equipment.set('/item_locations/back', { itemHrid: '/items/old_cape', enhancementLevel: 2 });
        game.prices['/items/sinister_cape:0'] = null;
        game.profitMode = 'hybrid';
        game.shops.shopItemDetailMap = {
            cape: { itemHrid: '/items/sinister_cape', costs: [{ itemHrid: '/items/token', count: 10 }] },
            sword: { itemHrid: '/items/holy_sword', costs: [{ itemHrid: '/items/token', count: 20 }] },
        };
        watchTarget('/items/sinister_cape', 0);

        const [target] = watchedTargets();
        // Hybrid sells the old one at its 12M ask, after the 4% tax
        expect(target).toMatchObject({ cost: 50_000_000 - 11_520_000, route: 'buy', fromShop: true });
        equipmentSavingsPanel.show();
        expect(document.body.textContent).toContain('Shop Price:');
        expect(document.body.textContent).not.toContain('no price');
    });

    test('with none owned and nowhere selling one there is nothing to model', () => {
        game.inventory = game.inventory.filter((item) => item.itemHrid !== '/items/sinister_cape');
        game.equipment.delete('/item_locations/back');
        game.prices['/items/sinister_cape:0'] = null;
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].cost).toBeNull();
    });

    test('with nothing to protect with, it quotes the run that has no protection', () => {
        // Offering a protected run at a protection nobody sells would price a
        // run that cannot be made
        game.prices['/items/mirror_of_protection:0'] = null;
        delete game.details['/items/mirror_of_protection'];
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].cost).toBe(200 * 2 * 1_000_000);
    });

    test('the card says it is an anvil run rather than a purchase', () => {
        watchTarget('/items/sinister_cape', 7);
        equipmentSavingsPanel.show();

        expect(text()).toContain('Not sold at this level');
        expect(text()).toContain('Enhancement Cost');
        expect(text()).toContain('Enhance +5');
        expect(text()).not.toContain(FAILED);
    });

    test('the card names whose bench the run was costed at', () => {
        // Four places sweep an enhancement path with four different parameter
        // sources, and until now only the tooltip admitted which it used. Same
        // word the tooltip's chip prints, so "Yours" means one thing everywhere
        watchTarget('/items/sinister_cape', 7);
        equipmentSavingsPanel.show();

        expect(text()).toContain('Enhancement Cost (Yours)');
    });

    test('a card added from the advisor names its own bench, and the quote only as a reference', () => {
        watchTarget('/items/sinister_cape', 7, { cost: 12_345_678, costSource: 'sim' });
        equipmentSavingsPanel.show();

        // The headline figure is this module's own, so it names whose bench it ran on
        expect(text()).toContain('Enhancement Cost (Yours)');
        expect(text()).toContain('Upgrade advisor when added (sim):');
        expect(text()).not.toContain('Priced here at');
    });

    test('it costs the run at your own bench, not the simulator settings', () => {
        // The simulator's manual defaults are a fully kitted enhancer. Costing
        // a cape at somebody else's bench quotes a run you cannot make.
        window.Toolasha.Utils.enhancementConfig.getEnhancingParams = () => {
            throw new Error('the simulator settings are not this character');
        };
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].cost).toBe(40 * 2 * 1_000_000 + 5 * 2_000_000);
    });

    test('without the calculator it is unpriced rather than wrong', () => {
        delete window.Toolasha;
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].cost).toBeNull();
    });
});

describe('the ladder', () => {
    // A run whose cost follows how far it has to climb, so a ladder starting
    // lower reads as dearer — the flat mock above cannot tell the two apart
    const cape = (level, count = 1) => ({
        itemHrid: '/items/sinister_cape',
        itemLocationHrid: '/item_locations/inventory',
        count,
        enhancementLevel: level,
    });

    beforeEach(() => {
        game.details['/items/sinister_cape'] = {
            name: 'Sinister Cape',
            itemLevel: 70,
            enhancementCosts: [{ itemHrid: '/items/shard', count: 2 }],
            equipmentDetail: { type: '/equipment_types/back' },
        };
        game.prices['/items/sinister_cape:0'] = { ask: 50_000_000, bid: 45_000_000 };
        game.details['/items/mirror_of_protection'] = { name: 'Mirror of Protection', sellPrice: 2_000_000 };
        game.prices['/items/mirror_of_protection:0'] = { ask: 2_000_000, bid: 1_800_000 };

        // The one on your back, and a spare in the bag
        game.inventory.push({ ...cape(5), itemLocationHrid: '/item_locations/back' }, cape(2));
        game.equipment.set('/item_locations/back', { itemHrid: '/items/sinister_cape', enhancementLevel: 5 });

        window.Toolasha = {
            Utils: {
                enhancementCalculator: {
                    calculateEnhancement: ({ targetLevel, startLevel, protectFrom }) =>
                        protectFrom > 0
                            ? { attempts: 10 * (targetLevel - startLevel), protectionCount: targetLevel - startLevel }
                            : { attempts: 100 * (targetLevel - startLevel), protectionCount: 0 },
                },
                enhancementConfig: {
                    getAutoDetectedParams: () => ({ enhancingLevel: 100, teas: {}, guzzlingBonus: 1 }),
                },
            },
        };
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    test('it counts from the second-best copy, not from the one you are wearing', () => {
        watchTarget('/items/sinister_cape', 7);
        const target = watchedTargets()[0];

        // Direct: two levels to climb — 20 attempts × 2 shards at 1M, plus two
        // mirrors at 2M
        expect(target.cost).toBe(44_000_000);
        // Ladder: five levels from the +2 spare, and the +5 stays on your back
        expect(target.ladder).toMatchObject({ spare: true, fromLevel: 2, cost: 110_000_000 });
    });

    test('the card says which copy it would climb', () => {
        watchTarget('/items/sinister_cape', 7);
        equipmentSavingsPanel.show();

        expect(text()).toContain('Ladder: enhance your +2 copy instead');
        expect(text()).not.toContain(FAILED);
    });

    test('a stack of two is two copies, so the spare is at the same level', () => {
        game.inventory = game.inventory.filter((item) => item.itemHrid !== '/items/sinister_cape');
        game.equipment.delete('/item_locations/back');
        game.inventory.push(cape(3, 2));
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].ladder).toMatchObject({ spare: true, fromLevel: 3 });
    });

    test('with only the one copy it prices a fresh base and says so', () => {
        game.inventory = game.inventory.filter((item) => (item.enhancementLevel || 0) !== 2);
        watchTarget('/items/sinister_cape', 7);
        equipmentSavingsPanel.show();

        // 50M for a +0 off the market, then seven levels of run
        expect(watchedTargets()[0].ladder).toMatchObject({
            spare: false,
            fromLevel: 0,
            base: 50_000_000,
            cost: 50_000_000 + 154_000_000,
        });
        expect(text()).toContain('Ladder: enhance a fresh +0 you buy instead');
    });

    describe('a fresh base you make', () => {
        beforeEach(() => {
            game.inventory = game.inventory.filter((item) => (item.enhancementLevel || 0) !== 2);
            // 30 shards at 1M, against 50M for a +0 off the market
            game.actions['/actions/make_cape'] = {
                name: 'Sinister Cape',
                type: '/action_types/tailoring',
                outputItems: [{ itemHrid: '/items/sinister_cape', count: 1 }],
                inputItems: [{ itemHrid: '/items/shard', count: 30 }],
            };
        });

        test('is what the ladder starts from when making one is cheaper than buying', () => {
            watchTarget('/items/sinister_cape', 7);
            equipmentSavingsPanel.show();

            expect(watchedTargets()[0].ladder).toMatchObject({
                spare: false,
                crafted: true,
                base: 30_000_000,
                cost: 30_000_000 + 154_000_000,
            });
            expect(text()).toContain('Ladder: enhance a fresh +0 you make instead');
        });

        test('is priced at what the crafting planner makes its materials for', () => {
            // The planner makes the shards at 600K rather than buying them at 1M
            window.Toolasha.Actions = {
                craftingPlanCalculator: plannerOf((itemHrid, count) => ({
                    itemHrid,
                    strategy: 'craft',
                    buyPrice: 1_000_000,
                    totalCost: 600_000 * count,
                    children: [],
                })),
            };
            watchTarget('/items/sinister_cape', 7);

            expect(watchedTargets()[0].ladder).toMatchObject({
                crafted: true,
                base: 18_000_000,
                cost: 18_000_000 + 154_000_000,
            });
        });

        test('makes a ladder where nobody sells the piece', () => {
            game.prices['/items/sinister_cape:0'] = null;
            watchTarget('/items/sinister_cape', 7);

            expect(watchedTargets()[0].ladder).toMatchObject({ crafted: true, base: 30_000_000 });
        });

        test('is still bought when buying is cheaper', () => {
            game.actions['/actions/make_cape'].inputItems[0].count = 60;
            watchTarget('/items/sinister_cape', 7);

            expect(watchedTargets()[0].ladder).toMatchObject({ crafted: false, base: 50_000_000 });
        });

        test('is not offered when your level is too low to make it', () => {
            game.skills = [{ skillHrid: '/skills/tailoring', level: 10 }];
            game.actions['/actions/make_cape'].levelRequirement = { skillHrid: '/skills/tailoring', level: 90 };
            watchTarget('/items/sinister_cape', 7);

            expect(watchedTargets()[0].ladder).toMatchObject({ crafted: false, base: 50_000_000 });
        });

        test('counts the sale of the bag copy it uses up in the real cost', () => {
            game.actions['/actions/make_cape'].upgradeItemHrid = '/items/plain_cape';
            game.details['/items/plain_cape'] = {
                name: 'Plain Cape',
                isTradable: true,
                equipmentDetail: { type: '/equipment_types/back' },
            };
            game.prices['/items/plain_cape:0'] = { ask: 20_000_000, bid: 10_000_000 };
            game.inventory.push({
                itemHrid: '/items/plain_cape',
                itemLocationHrid: '/item_locations/inventory',
                count: 3,
            });
            setNoSell(true);
            watchTarget('/items/sinister_cape', 7);
            const target = watchedTargets()[0];
            const ladder = target.routes.find((route) => route.id === 'ladder');

            expect(target.ladder).toMatchObject({ crafted: true, base: 30_000_000 });
            expect(ladder.real).toBe(ladder.cash + 9_600_000);
        });

        test('never uses up the piece you are wearing', () => {
            // Wearing the plain cape the recipe upgrades, and no Sinister Cape at all
            game.inventory = game.inventory.filter((item) => item.itemHrid !== '/items/sinister_cape');
            game.actions['/actions/make_cape'].upgradeItemHrid = '/items/plain_cape';
            game.details['/items/plain_cape'] = {
                name: 'Plain Cape',
                equipmentDetail: { type: '/equipment_types/back' },
            };
            game.inventory.push({
                itemHrid: '/items/plain_cape',
                itemLocationHrid: '/item_locations/back',
                count: 1,
                enhancementLevel: 3,
            });
            game.equipment.set('/item_locations/back', { itemHrid: '/items/plain_cape', enhancementLevel: 3 });
            watchTarget('/items/sinister_cape', 7);

            expect(watchedTargets()[0].ladder).toMatchObject({ crafted: false, base: 50_000_000 });
        });
    });

    test('with no spare and nowhere to get one there is no ladder to offer', () => {
        game.inventory = game.inventory.filter((item) => (item.enhancementLevel || 0) !== 2);
        game.prices['/items/sinister_cape:0'] = null;
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].ladder).toBeNull();
        expect(equipmentSavingsPanel.panel).toBeFalsy();
    });

    test('the copy it climbs is the second best, wherever the best one is', () => {
        // A +6 in the bag is now the best copy, so the direct cost counts from
        // there and the ladder falls to the +5 on your back
        game.inventory.push(cape(6));
        watchTarget('/items/sinister_cape', 7);
        const target = watchedTargets()[0];

        expect(target.fromLevel).toBe(6);
        expect(target.ladder).toMatchObject({ spare: true, fromLevel: 5, cost: 44_000_000 });
    });

    test('a copy already at the target leaves no run to price, and so no ladder', () => {
        game.inventory.push(cape(7));
        watchTarget('/items/sinister_cape', 7);

        expect(watchedTargets()[0].ladder).toBeNull();
    });

    test('an equipped copy with no count field still counts as owned', () => {
        // Equipped pieces don't reliably carry a count field the way stacked
        // inventory items do (see loadout-snapshot.js highestOwnedEnhancements
        // and the custom-tabs binding-sync fix for the same family of bug).
        // Replace the +5 worn copy with one that has no `count` at all.
        game.inventory = game.inventory.filter((item) => item.itemLocationHrid !== '/item_locations/back');
        game.inventory.push({
            itemHrid: '/items/sinister_cape',
            itemLocationHrid: '/item_locations/back',
            enhancementLevel: 5,
        });
        watchTarget('/items/sinister_cape', 7);
        const target = watchedTargets()[0];

        // Direct cost should still count from the equipped +5, not treat it as
        // unowned and price from +0
        expect(target.fromLevel).toBe(5);
        expect(target.cost).toBe(44_000_000);
    });
});

describe('which run the card is saving towards', () => {
    // The same two-copy shape the ladder block above uses: one on your back and
    // a spare in the bag, so both paths exist and there is a choice to make
    const cape = (level, count = 1) => ({
        itemHrid: '/items/sinister_cape',
        itemLocationHrid: '/item_locations/inventory',
        count,
        enhancementLevel: level,
    });

    beforeEach(() => {
        game.details['/items/sinister_cape'] = {
            name: 'Sinister Cape',
            itemLevel: 70,
            enhancementCosts: [{ itemHrid: '/items/shard', count: 2 }],
            equipmentDetail: { type: '/equipment_types/back' },
        };
        game.prices['/items/sinister_cape:0'] = { ask: 50_000_000, bid: 45_000_000 };
        game.details['/items/mirror_of_protection'] = { name: 'Mirror of Protection', sellPrice: 2_000_000 };
        game.prices['/items/mirror_of_protection:0'] = { ask: 2_000_000, bid: 1_800_000 };

        game.inventory.push({ ...cape(5), itemLocationHrid: '/item_locations/back' }, cape(2));
        game.equipment.set('/item_locations/back', { itemHrid: '/items/sinister_cape', enhancementLevel: 5 });

        window.Toolasha = {
            Utils: {
                enhancementCalculator: {
                    // Cost that follows how far the run has to climb, so the
                    // two paths are different numbers rather than the same one
                    calculateEnhancement: ({ targetLevel, startLevel, protectFrom }) =>
                        protectFrom > 0
                            ? { attempts: 10 * (targetLevel - startLevel), protectionCount: targetLevel - startLevel }
                            : { attempts: 100 * (targetLevel - startLevel), protectionCount: 0 },
                },
                enhancementConfig: {
                    getAutoDetectedParams: () => ({ enhancingLevel: 100, teas: {}, guzzlingBonus: 1 }),
                },
            },
        };
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    test('the direct run is what a fresh target is costed along', () => {
        watchTarget('/items/sinister_cape', 7);

        expect(isLaddering('/items/sinister_cape', 7)).toBe(false);
        expect(watchedTargets()[0].mode).toBe('direct');
        expect(watchedTargets()[0].cost).toBe(44_000_000);
    });

    test('the switch moves the cost, the bar and the countdown onto the ladder', () => {
        watchTarget('/items/sinister_cape', 7);
        const before = watchedTargets()[0];

        toggleLaddering('/items/sinister_cape', 7);
        const after = watchedTargets()[0];

        expect(after.mode).toBe('ladder');
        // Five levels from the +2 spare rather than two from the +5 you wear
        expect(after.cost).toBe(110_000_000);
        // The bar and the ETA are read off the cost, so both have to move with it
        expect(after.fraction).toBeLessThan(before.fraction);
        expect(after.needed).toBe(110_000_000 - 60_000_000);
        expect(after.seconds).not.toBe(before.seconds);
    });

    test('and back again, leaving the direct run as the basis', () => {
        watchTarget('/items/sinister_cape', 7);
        toggleLaddering('/items/sinister_cape', 7);
        toggleLaddering('/items/sinister_cape', 7);

        expect(isLaddering('/items/sinister_cape', 7)).toBe(false);
        expect(watchedTargets()[0].cost).toBe(44_000_000);
    });

    test('the choice is written back with the watch entry, not held in the panel', async () => {
        watchTarget('/items/sinister_cape', 7);
        game.writes = [];
        toggleLaddering('/items/sinister_cape', 7);
        await flushSavingsWrites();

        const last = game.writes[game.writes.length - 1];
        expect(last.key).toContain('equipmentSavings');
        expect(last.value.targets['/items/sinister_cape::7'].mode).toBe('ladder');
    });

    test('the choice belongs to one target rather than to the whole list', () => {
        game.details['/items/sinister_hood'] = {
            name: 'Sinister Hood',
            itemLevel: 70,
            enhancementCosts: [{ itemHrid: '/items/shard', count: 2 }],
            equipmentDetail: { type: '/equipment_types/head' },
        };
        game.prices['/items/sinister_hood:0'] = { ask: 20_000_000, bid: 18_000_000 };
        game.inventory.push(
            { itemHrid: '/items/sinister_hood', itemLocationHrid: '/item_locations/inventory', count: 2 },
            { itemHrid: '/items/sinister_hood', itemLocationHrid: '/item_locations/inventory', count: 1 }
        );

        watchTarget('/items/sinister_cape', 7);
        watchTarget('/items/sinister_hood', 7);
        toggleLaddering('/items/sinister_cape', 7);

        expect(isLaddering('/items/sinister_cape', 7)).toBe(true);
        expect(isLaddering('/items/sinister_hood', 7)).toBe(false);
    });

    test('the two rows swap places rather than the card losing one', () => {
        watchTarget('/items/sinister_cape', 7);
        equipmentSavingsPanel.show();
        expect(text()).toContain('Enhance +5 → +7');
        expect(text()).toContain('Ladder: enhance your +2 copy instead');

        toggleLaddering('/items/sinister_cape', 7);
        equipmentSavingsPanel.render();

        expect(text()).toContain('Ladder: enhance your +2 copy');
        expect(text()).toContain('Direct: enhance your +5 copy instead');
        expect(text()).not.toContain('Enhance +5 → +7');
        expect(text()).not.toContain(FAILED);
    });

    test('the switch is on the card, naming the path it is on', () => {
        watchTarget('/items/sinister_cape', 7);
        equipmentSavingsPanel.show();

        const button = equipmentSavingsPanel.panel.querySelector('[data-target-ladder="/items/sinister_cape"]');
        expect(button.textContent).toBe('Direct');

        button.click();
        expect(
            equipmentSavingsPanel.panel.querySelector('[data-target-ladder="/items/sinister_cape"]').textContent
        ).toBe('Ladder');
    });

    test('a target with no ladder to climb is offered no switch', () => {
        // Only the one copy, and nothing selling another
        game.inventory = game.inventory.filter((item) => (item.enhancementLevel || 0) !== 2);
        game.prices['/items/sinister_cape:0'] = null;
        watchTarget('/items/sinister_cape', 7);
        equipmentSavingsPanel.show();

        expect(watchedTargets()[0].ladder).toBeNull();
        expect(equipmentSavingsPanel.panel.querySelector('[data-target-ladder]')).toBeNull();
    });

    test('a ladder that disappears falls back to the direct run rather than to nothing', () => {
        watchTarget('/items/sinister_cape', 7);
        toggleLaddering('/items/sinister_cape', 7);
        // The spare gets sold
        game.inventory = game.inventory.filter((item) => (item.enhancementLevel || 0) !== 2);
        game.prices['/items/sinister_cape:0'] = null;

        expect(watchedTargets()[0].mode).toBe('direct');
        expect(watchedTargets()[0].cost).toBe(44_000_000);
        // And the choice is remembered, so buying another spare puts it back
        expect(isLaddering('/items/sinister_cape', 7)).toBe(true);
    });
});

describe('what a run costs, through the real Markov chain', () => {
    // The mocks above make the strategy search trivial — every protected run
    // costs the same whatever level it protects from — which is exactly the
    // thing that hid this. The real chain is the only thing that can tell a
    // protect-from-+2 run from a protect-from-+5 one, and the difference
    // between them is where the reported price went wrong.
    beforeEach(async () => {
        globalThis.math = await import('mathjs');
        const { calculateEnhancement } = await import('../../utils/enhancement-calculator.js');

        game.details['/items/sinister_cape'] = {
            name: 'Sinister Cape',
            itemLevel: 50,
            enhancementCosts: [{ itemHrid: '/items/shard', count: 1 }],
            equipmentDetail: { type: '/equipment_types/back' },
        };
        game.prices['/items/shard:0'] = { ask: 1_000_000, bid: 900_000 };
        game.details['/items/mirror_of_protection'] = { name: 'Mirror of Protection', sellPrice: 240_000 };
        game.prices['/items/mirror_of_protection:0'] = { ask: 240_000, bid: 220_000 };

        window.Toolasha = {
            Utils: {
                enhancementCalculator: { calculateEnhancement },
                enhancementConfig: {
                    getAutoDetectedParams: () => ({
                        enhancingLevel: 84,
                        toolBonus: 4,
                        speedBonus: 0,
                        teas: { blessed: false },
                        guzzlingBonus: 1,
                    }),
                },
            },
        };
        // mathjs's dynamic import alone measures ~0.7 s standalone (see
        // enhancement-config.test.js) and imports fresh per test here since
        // this hook is what does the importing; under the full suite's worker
        // contention that races vitest's 5 s default hook timeout, independent
        // of any per-test timeout on the tests that follow.
    }, 30_000);

    afterEach(() => {
        delete window.Toolasha;
        delete globalThis.math;
    });

    test('starting higher is never dearer than starting lower', () => {
        // The bug this pins: the protection search was bounded below at the
        // start level, so a run beginning at +5 could only protect from +5
        // while a run beginning at +4 was allowed to protect from +4 — and the
        // card reported a +4 → +7 ladder at 173M against a +5 → +7 direct run
        // at 214M, which says the anvil pays you to throw a level away.
        const costs = [0, 1, 2, 3, 4, 5, 6].map((start) => enhancementCost('/items/sinister_cape', 7, start));

        expect(costs.every((cost) => cost > 0)).toBe(true);
        for (let i = 1; i < costs.length; i++) expect(costs[i]).toBeLessThanOrEqual(costs[i - 1]);
        // Seven real chains: ~1 s alone, far past vitest's 5 s default under full-suite load
    }, 30_000);

    test('a material with no quote and no recipe makes the run unpriced, not cheaper', () => {
        const priced = enhancementCost('/items/sinister_cape', 7, 5);
        expect(priced).toBeGreaterThan(0);

        // The vendor pays 50,000 for it; that is not a price anyone will sell it at
        game.details['/items/relic'] = { name: 'Relic', sellPrice: 50_000 };
        game.details['/items/sinister_cape'].enhancementCosts.push({ itemHrid: '/items/relic', count: 1 });

        expect(enhancementCost('/items/sinister_cape', 7, 5)).toBeNull();
    });

    test('a material priced by a craft with an unpriced input makes the run unpriced, not cheaper', () => {
        expect(enhancementCost('/items/sinister_cape', 7, 5)).toBeGreaterThan(0);

        // Crafted from a priced shard and a dust nobody sells: the craft figure is a partial bill
        game.details['/items/crafted_charm'] = { name: 'Crafted Charm' };
        game.details['/items/dust'] = { name: 'Dust' };
        game.actions['/actions/make_charm'] = {
            type: '/action_types/crafting',
            inputItems: [
                { itemHrid: '/items/shard', count: 1 },
                { itemHrid: '/items/dust', count: 1 },
            ],
            outputItems: [{ itemHrid: '/items/crafted_charm', count: 1 }],
        };
        game.details['/items/sinister_cape'].enhancementCosts.push({ itemHrid: '/items/crafted_charm', count: 1 });

        expect(enhancementCost('/items/sinister_cape', 7, 5)).toBeNull();
    });

    test('a partial protection price makes the run unpriced rather than a firm figure, and is its own cache key', () => {
        try {
            expect(enhancementCost('/items/sinister_cape', 7, 5)).toBeGreaterThan(0);
            protectionQuote.partial = true;
            expect(enhancementCost('/items/sinister_cape', 7, 5)).toBeNull();
            protectionQuote.partial = false;
            expect(enhancementCost('/items/sinister_cape', 7, 5)).toBeGreaterThan(0);
        } finally {
            protectionQuote.partial = false;
        }
    });

    test('a partial protection price does not taint a run that spends no protection', () => {
        try {
            const clean = enhancementCost('/items/sinister_cape', 1, 0);
            expect(clean).toBeGreaterThan(0);
            protectionQuote.partial = true;
            expect(enhancementCost('/items/sinister_cape', 1, 0)).toBe(clean);
        } finally {
            protectionQuote.partial = false;
        }
    });

    test('the two levels the report was about, the right way round', () => {
        const fromFive = enhancementCost('/items/sinister_cape', 7, 5);
        const fromFour = enhancementCost('/items/sinister_cape', 7, 4);

        expect(Math.round(fromFive)).toBe(81_926_437);
        expect(Math.round(fromFour)).toBe(101_311_834);
        expect(fromFive).toBeLessThan(fromFour);
    });

    test('both paths on the card come from that same chain', () => {
        game.inventory.push(
            {
                itemHrid: '/items/sinister_cape',
                itemLocationHrid: '/item_locations/back',
                count: 1,
                enhancementLevel: 5,
            },
            {
                itemHrid: '/items/sinister_cape',
                itemLocationHrid: '/item_locations/inventory',
                count: 1,
                enhancementLevel: 4,
            }
        );
        game.equipment.set('/item_locations/back', { itemHrid: '/items/sinister_cape', enhancementLevel: 5 });
        watchTarget('/items/sinister_cape', 7);

        const direct = watchedTargets()[0];
        expect(Math.round(direct.cost)).toBe(81_926_437);
        expect(Math.round(direct.ladder.cost)).toBe(101_311_834);
        // Which is the ordering the ladder line has always claimed: the safe
        // way round costs more, because it starts a level lower
        expect(direct.ladder.cost).toBeGreaterThan(direct.cost);

        toggleLaddering('/items/sinister_cape', 7);
        const laddered = watchedTargets()[0];
        expect(Math.round(laddered.cost)).toBe(101_311_834);
        expect(Math.round(laddered.direct)).toBe(81_926_437);
    });

    test('the protection search reaches below the level the run starts at', () => {
        // With no protection to buy there is only the ruinous unprotected run,
        // and it is far dearer than the protected one — which is what makes the
        // strategy search worth having at all
        game.prices['/items/mirror_of_protection:0'] = null;
        delete game.details['/items/mirror_of_protection'];

        expect(enhancementCost('/items/sinister_cape', 7, 5)).toBeGreaterThan(400_000_000);
    });
});

describe('ability levels on the savings list', () => {
    test('a goal is costed in books at what the market wants for them', async () => {
        // Lv40 → Lv46 is 6M experience at 500 an advanced book, so twelve
        // thousand books at the mid of 12k/8k
        await watchAbility('/abilities/fierce_aura', 46);

        const [goal] = watchedAbilityGoals();
        expect(goal.cost).toBe(120_000_000);
        expect(goal.name).toBe('Fierce Aura Lv46');
        expect(goal.currentLevel).toBe(40);
        expect(goal.targetLevel).toBe(46);
    });

    test('the books point at the item, which is the thing with a price', async () => {
        await watchAbility('/abilities/fierce_aura', 46);
        expect(watchedAbilityGoals()[0].itemHrid).toBe('/items/fierce_aura');
    });

    test('progress is the same question the gear asks: coins against the cost', async () => {
        await watchAbility('/abilities/fierce_aura', 46);

        const [goal] = watchedAbilityGoals();
        expect(goal.fraction).toBe(0.5);
        expect(goal.needed).toBe(60_000_000);
        expect(goal.affordable).toBe(false);
    });

    test('adding a goal for an ability that has one replaces it', async () => {
        // A later sim run refines the same intention; two rows would show both
        await watchAbility('/abilities/fierce_aura', 46);
        await watchAbility('/abilities/fierce_aura', 50);

        const goals = watchedAbilityGoals();
        expect(goals).toHaveLength(1);
        expect(goals[0].targetLevel).toBe(50);
        expect(goals[0].cost).toBe(200_000_000);
    });

    test("an ability goal follows today's book price, not the cost from when it was added", async () => {
        await watchAbility('/abilities/fierce_aura', 46);
        const before = watchedAbilityGoals()[0].cost;

        game.bookPrices['/items/fierce_aura'] = { ask: 24_000, bid: 16_000 };
        expect(watchedAbilityGoals()[0].cost).toBe(before * 2);
    });

    test('a level already reached is done rather than lingering at full price', async () => {
        await watchAbility('/abilities/fierce_aura', 30);

        const [goal] = watchedAbilityGoals();
        expect(goal.done).toBe(true);
        expect(goal.cost).toBe(0);
        expect(goal.affordable).toBe(true);
    });

    test('a book nobody is selling is unpriced rather than free', async () => {
        game.bookPrices = {};
        await watchAbility('/abilities/fierce_aura', 46);

        const [goal] = watchedAbilityGoals();
        expect(goal.cost).toBeNull();
        expect(goal.affordable).toBe(false);
    });

    test('a cost can be given when the market has none', async () => {
        game.bookPrices = {};
        await watchAbility('/abilities/fierce_aura', 46, 30_000_000);

        expect(watchedAbilityGoals()[0].cost).toBe(30_000_000);
    });

    test('an unlearned ability starts from nothing, and pays for the book that learns it', async () => {
        game.bookPrices['/items/toxic_pollen'] = { ask: 1_000, bid: 1_000 };
        // 30M of experience at 500 a book, plus the one that learns it
        expect(abilityBookCost('/abilities/toxic_pollen', 30)).toBe(60_001_000);
    });

    test('books already in the bag are not counted as still to buy', () => {
        game.bookPrices['/items/toxic_pollen'] = { ask: 1_000, bid: 1_000 };
        const held = (count, itemLocationHrid = '/item_locations/inventory') => ({
            itemHrid: '/items/toxic_pollen',
            count,
            enhancementLevel: 0,
            itemLocationHrid,
        });
        game.inventory.push(held(1_000), held(500, '/item_locations/market_listing'));

        // 60,001 books to buy, 1,000 held: the listed copies are not in the bag
        expect(abilityBookCost('/abilities/toxic_pollen', 30)).toBe(59_001_000);
    });

    test('removing one takes it off the list', async () => {
        await watchAbility('/abilities/fierce_aura', 46);
        await unwatchAbility('/abilities/fierce_aura');

        expect(watchedAbilityGoals()).toEqual([]);
    });

    test('a goal with no level is not a goal', async () => {
        await watchAbility('/abilities/fierce_aura', 0);
        expect(watchedAbilityGoals()).toEqual([]);
    });

    test('goals are written into the same record the gear is', async () => {
        watchTarget('/items/holy_sword');
        game.writes = [];
        await watchAbility('/abilities/fierce_aura', 46);
        await flushSavingsWrites();

        const last = game.writes[game.writes.length - 1];
        expect(last.key).toContain('equipmentSavings');
        // Both sides survive one write, because there is only one writer
        expect(last.value.targets['/items/holy_sword']).toBeDefined();
        expect(last.value.abilities['/abilities/fierce_aura'].targetLevel).toBe(46);
    });
});

describe('house levels on the savings list', () => {
    test('a goal is costed across every level from where the room is', async () => {
        // Lv3 → Lv5: 10M + 10 lumber, then 20M + 40 lumber, at a million a log
        await watchHouse('/house_rooms/mystical_study', 5);

        const [goal] = watchedHouseGoals();
        expect(goal.cost).toBe(80_000_000);
        expect(goal.name).toBe('Mystical Study Lv5');
        expect(goal.currentLevel).toBe(3);
        expect(goal.targetLevel).toBe(5);
    });

    test("a house goal follows today's prices, not the cost from when it was added", async () => {
        await watchHouse('/house_rooms/mystical_study', 5);
        expect(watchedHouseGoals()[0].cost).toBe(80_000_000);

        // Logs double: 50 logs across the two levels cost 50M more
        const key = Object.keys(game.prices).find((hrid) => hrid.includes('lumber'));
        game.prices[key] = { ask: 2_000_000, bid: 2_000_000 };
        expect(watchedHouseGoals()[0].cost).toBe(130_000_000);
    });

    test('a custom material price costs the level, 0 included, as the house cost panel counts it', () => {
        const key = Object.keys(game.prices)
            .find((hrid) => hrid.includes('lumber'))
            .split(':')[0];
        try {
            game.customBuy = { [key]: 0 };
            expect(houseUpgradeCost('/house_rooms/mystical_study', 4)).toBe(10_000_000);
        } finally {
            delete game.customBuy;
        }
    });

    test('a typed cost stands only while the market cannot say', async () => {
        const key = Object.keys(game.prices).find((hrid) => hrid.includes('lumber'));
        const saved = game.prices[key];
        delete game.prices[key];
        await watchHouse('/house_rooms/mystical_study', 5, 70_000_000);
        expect(watchedHouseGoals()[0].cost).toBe(70_000_000);

        game.prices[key] = saved;
        expect(watchedHouseGoals()[0].cost).toBe(80_000_000);
    });

    test('coins in the build list count at face value rather than being priced', () => {
        // A coin has no order book; leaving it out understates the level by
        // exactly the coin part of it
        expect(houseUpgradeCost('/house_rooms/mystical_study', 4)).toBe(20_000_000);
    });

    test('the room the character has is where the count starts', () => {
        expect(houseRoomLevels().get('/house_rooms/mystical_study')).toBe(3);
        expect(houseRoomLevels().get('/house_rooms/gym')).toBeUndefined();
    });

    test('a room never built pays for every level from the first', () => {
        expect(houseUpgradeCost('/house_rooms/gym', 1)).toBe(1_000_000);
    });

    test('progress is the same question the gear asks: coins against the cost', async () => {
        await watchHouse('/house_rooms/mystical_study', 5);

        const [goal] = watchedHouseGoals();
        expect(goal.fraction).toBe(0.75);
        expect(goal.needed).toBe(20_000_000);
        expect(goal.affordable).toBe(false);
    });

    test('adding a goal for a room that has one replaces it', async () => {
        await watchHouse('/house_rooms/mystical_study', 4);
        await watchHouse('/house_rooms/mystical_study', 5);

        const goals = watchedHouseGoals();
        expect(goals).toHaveLength(1);
        expect(goals[0].targetLevel).toBe(5);
        expect(goals[0].cost).toBe(80_000_000);
    });

    test('a level already built is done rather than lingering at full price', async () => {
        await watchHouse('/house_rooms/mystical_study', 3);

        const [goal] = watchedHouseGoals();
        expect(goal.done).toBe(true);
        expect(goal.cost).toBe(0);
        expect(goal.affordable).toBe(true);
    });

    test('a material nobody is selling makes the build unpriced rather than cheap', async () => {
        delete game.prices['/items/lumber:0'];
        await watchHouse('/house_rooms/mystical_study', 5);

        const [goal] = watchedHouseGoals();
        expect(goal.cost).toBeNull();
        expect(goal.affordable).toBe(false);
    });

    test('a cost can be given when the market has none', async () => {
        delete game.prices['/items/lumber:0'];
        await watchHouse('/house_rooms/mystical_study', 5, 30_000_000);

        expect(watchedHouseGoals()[0].cost).toBe(30_000_000);
    });

    test('a room the game has no build costs for is unpriced', () => {
        expect(houseUpgradeCost('/house_rooms/unknown', 4)).toBeNull();
    });

    test('a level past the one the game builds to is capped rather than costed', async () => {
        await watchHouse('/house_rooms/mystical_study', 12);
        expect(watchedHouseGoals()[0].targetLevel).toBe(8);
    });

    test('removing one takes it off the list', async () => {
        await watchHouse('/house_rooms/mystical_study', 5);
        await unwatchHouse('/house_rooms/mystical_study');

        expect(watchedHouseGoals()).toEqual([]);
    });

    test('a goal with no level is not a goal', async () => {
        await watchHouse('/house_rooms/mystical_study', 0);
        expect(watchedHouseGoals()).toEqual([]);
    });

    test('goals are written into the same record the gear and the abilities are', async () => {
        watchTarget('/items/holy_sword');
        await watchAbility('/abilities/fierce_aura', 46);
        game.writes = [];
        await watchHouse('/house_rooms/mystical_study', 5);
        await flushSavingsWrites();

        const last = game.writes[game.writes.length - 1];
        expect(last.key).toContain('equipmentSavings');
        // All three sides survive one write, because there is only one writer
        expect(last.value.targets['/items/holy_sword']).toBeDefined();
        expect(last.value.abilities['/abilities/fierce_aura'].targetLevel).toBe(46);
        expect(last.value.houses['/house_rooms/mystical_study'].targetLevel).toBe(5);
    });
});

describe('the whole list, with levels on it', () => {
    test('a level to save for is part of what the plan costs', async () => {
        watchTarget('/items/rough_boots');
        await watchAbility('/abilities/fierce_aura', 46);

        const plan = everything();
        expect(plan.abilities).toHaveLength(1);
        expect(plan.cost).toBe(125_000_000);
    });

    test('a level already reached is not still being saved for', async () => {
        watchTarget('/items/rough_boots');
        await watchAbility('/abilities/fierce_aura', 30);

        const plan = everything();
        expect(plan.cost).toBe(5_000_000);
        expect(plan.abilities[0].done).toBe(true);
    });

    test('a room to build is part of what the plan costs', async () => {
        watchTarget('/items/rough_boots');
        await watchHouse('/house_rooms/mystical_study', 5);

        const plan = everything();
        expect(plan.houses).toHaveLength(1);
        expect(plan.cost).toBe(85_000_000);
    });

    test('a room already built is not still being saved for', async () => {
        watchTarget('/items/rough_boots');
        await watchHouse('/house_rooms/mystical_study', 3);

        const plan = everything();
        expect(plan.cost).toBe(5_000_000);
        expect(plan.houses[0].done).toBe(true);
    });
});

describe('the panel draws levels', () => {
    test('a goal appears with its label, its cost and where it is', async () => {
        await watchAbility('/abilities/fierce_aura', 46);
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
        expect(text()).toContain('Ability Levels');
        expect(text()).toContain('Fierce Aura Lv46');
        expect(text()).toContain('40 → 46');
    });

    test('a goal that has happened says so rather than showing a full bar and nothing else', async () => {
        await watchAbility('/abilities/fierce_aura', 30);
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
        expect(text()).toContain('Reached at Lv40');
    });

    test('the panel offers to add one, and the picker lists the abilities', async () => {
        equipmentSavingsPanel.show();
        expect(text()).not.toContain(FAILED);

        const add = equipmentSavingsPanel.panel.querySelector('[data-add-ability]');
        expect(add).not.toBeNull();

        add.click();
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-ability]')).not.toBeNull();
        expect(text()).toContain('Pick an ability.');
    });

    test('picking, levelling and watching puts it on the list', async () => {
        equipmentSavingsPanel.show();
        equipmentSavingsPanel.panel.querySelector('[data-add-ability]').click();

        const picker = equipmentSavingsPanel.panel.querySelector('[data-pick-ability]');
        picker.value = '/abilities/fierce_aura';
        picker.dispatchEvent(new Event('change'));

        const level = equipmentSavingsPanel.panel.querySelector('[data-ability-level]');
        // The form opens on the next level up rather than on one already had
        expect(level.value).toBe('41');
        level.value = '46';
        level.dispatchEvent(new Event('input'));

        equipmentSavingsPanel.panel.querySelector('[data-save-ability]').click();
        await vi.waitFor(() => expect(watchedAbilityGoals()).toHaveLength(1));

        expect(watchedAbilityGoals()[0].targetLevel).toBe(46);
        expect(watchedAbilityGoals()[0].cost).toBe(120_000_000);
    });

    test('a goal can be taken off from its card', async () => {
        await watchAbility('/abilities/fierce_aura', 46);
        equipmentSavingsPanel.show();

        equipmentSavingsPanel.panel.querySelector('[data-remove-ability]').click();
        await vi.waitFor(() => expect(watchedAbilityGoals()).toHaveLength(0));
    });

    test('the abilities you have learned lead the picker, the rest follow', () => {
        const choices = abilityChoices();
        expect(choices[0]).toMatchObject({ abilityHrid: '/abilities/fierce_aura', level: 40, learned: true });
        expect(choices.map((choice) => choice.abilityHrid)).toContain('/abilities/toxic_pollen');
        expect(choices.find((choice) => choice.abilityHrid === '/abilities/toxic_pollen').learned).toBe(false);
    });

    test('a panel with only levels on it is not an empty panel', async () => {
        setLocked(true);
        await watchAbility('/abilities/fierce_aura', 46);
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
        expect(text()).toContain('Fierce Aura Lv46');
        expect(text()).not.toContain('Nothing being saved for yet');
    });
});

describe('the panel draws house levels', () => {
    test('a goal appears with its label, its cost and where the room is', async () => {
        await watchHouse('/house_rooms/mystical_study', 5);
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
        expect(text()).toContain('House Levels');
        expect(text()).toContain('Mystical Study Lv5');
        expect(text()).toContain('3 → 5');
    });

    test('a room already built says so rather than showing a full bar and nothing else', async () => {
        await watchHouse('/house_rooms/mystical_study', 3);
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
        expect(text()).toContain('Reached at Lv3');
    });

    test('the panel offers to add one, and the picker lists the rooms', async () => {
        equipmentSavingsPanel.show();
        expect(text()).not.toContain(FAILED);

        const add = equipmentSavingsPanel.panel.querySelector('[data-add-house]');
        expect(add).not.toBeNull();

        add.click();
        expect(equipmentSavingsPanel.panel.querySelector('[data-pick-house]')).not.toBeNull();
        expect(text()).toContain('Pick a room.');
    });

    test('picking, levelling and watching puts it on the list', async () => {
        equipmentSavingsPanel.show();
        equipmentSavingsPanel.panel.querySelector('[data-add-house]').click();

        const picker = equipmentSavingsPanel.panel.querySelector('[data-pick-house]');
        picker.value = '/house_rooms/mystical_study';
        picker.dispatchEvent(new Event('change'));

        const level = equipmentSavingsPanel.panel.querySelector('[data-house-level]');
        // The form opens on the next level up rather than on one already built
        expect(level.value).toBe('4');
        level.value = '5';
        level.dispatchEvent(new Event('input'));

        equipmentSavingsPanel.panel.querySelector('[data-save-house]').click();
        await vi.waitFor(() => expect(watchedHouseGoals()).toHaveLength(1));

        expect(watchedHouseGoals()[0].targetLevel).toBe(5);
        expect(watchedHouseGoals()[0].cost).toBe(80_000_000);
    });

    test('a typed level past the cap is held at the cap', async () => {
        equipmentSavingsPanel.show();
        equipmentSavingsPanel.panel.querySelector('[data-add-house]').click();

        const picker = equipmentSavingsPanel.panel.querySelector('[data-pick-house]');
        picker.value = '/house_rooms/mystical_study';
        picker.dispatchEvent(new Event('change'));

        const level = equipmentSavingsPanel.panel.querySelector('[data-house-level]');
        level.value = '12';
        level.dispatchEvent(new Event('input'));
        level.dispatchEvent(new Event('change'));

        expect(equipmentSavingsPanel.panel.querySelector('[data-house-level]').value).toBe('8');
    });

    test('a goal can be taken off from its card', async () => {
        await watchHouse('/house_rooms/mystical_study', 5);
        equipmentSavingsPanel.show();

        equipmentSavingsPanel.panel.querySelector('[data-remove-house]').click();
        await vi.waitFor(() => expect(watchedHouseGoals()).toHaveLength(0));
    });

    test('the rooms you have built lead the picker, and a maxed one is not offered', () => {
        const choices = houseChoices();
        expect(choices[0]).toMatchObject({ houseRoomHrid: '/house_rooms/mystical_study', level: 3, built: true });
        // The Dojo is already at the level the game stops at, so there is
        // nothing left to save for
        expect(choices.map((choice) => choice.houseRoomHrid)).not.toContain('/house_rooms/dojo');
        expect(choices.find((choice) => choice.houseRoomHrid === '/house_rooms/gym').built).toBe(false);
    });

    test('a panel with only rooms on it is not an empty panel', async () => {
        setLocked(true);
        await watchHouse('/house_rooms/mystical_study', 5);
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
        expect(text()).toContain('Mystical Study Lv5');
        expect(text()).not.toContain('Nothing being saved for yet');
    });

    test('the room is what the header watches when it is the nearest thing to done', async () => {
        await watchHouse('/house_rooms/mystical_study', 5);
        equipmentSavingsPanel.show();

        expect(text()).not.toContain(FAILED);
        // The headline names it, and Everything counts it
        expect(text()).toContain('1 house level');
    });
});

describe('the marketplace a watched enhancement opens', () => {
    // The maintainer's case: a refinement that RETAINS enhancement, watched at
    // +12. The card costs the base at +12; every link and the Missing Mats
    // button have to shop for the same thing, or the panel quotes one piece and
    // the marketplace shows another a fifth the price.
    const openCalls = [];

    const watchRefinedAt12 = () => {
        game.actions['/actions/refine'].retainAllEnhancement = true;
        // The finished ★+12 is listed, so the card takes the craft path rather
        // than treating the target as something only an anvil can produce
        game.prices['/items/refined_spear:12'] = { ask: 2_000_000_000, bid: 1_800_000_000 };
        watchTarget('/items/refined_spear', 12);
        toggleCrafting('/items/refined_spear', 12);
    };

    beforeEach(() => {
        openCalls.length = 0;
        window.Toolasha = {
            Actions: {
                missingMaterialsButton: {
                    openMissingMaterials: (...args) => {
                        openCalls.push(args);
                    },
                },
            },
        };
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    const clickMissingMats = () => {
        const button = Array.from(equipmentSavingsPanel.panel.querySelectorAll('button')).find((element) =>
            /^(Missing Mats Marketplace|Next: buy )/.test(element.textContent)
        );
        expect(button).toBeTruthy();
        button.click();
    };

    test('the route is reported, not just its price: a listed base is shopped for at the level', () => {
        // A +12 on the market, and no enhancing bench to run a ladder on
        game.prices['/items/plain_spear:12'] = { ask: 500_000_000, bid: 450_000_000 };
        const recipe = { upgradeItemHrid: '/items/plain_spear', retainAllEnhancement: true };

        expect(upgradeBaseRoute(recipe, 12, () => 300_000_000)).toEqual({ cost: 500_000_000, level: 12 });
    });

    test('the route is 0 when the enhance run wins, because what is bought then is a +0', () => {
        game.details['/items/plain_spear'].itemLevel = 90;
        game.details['/items/plain_spear'].enhancementCosts = [{ itemHrid: '/items/shard', count: 2 }];
        window.Toolasha.Utils = {
            enhancementCalculator: { calculateEnhancement: () => ({ attempts: 2, protectionCount: 0 }) },
            enhancementConfig: { getAutoDetectedParams: () => ({ enhancingLevel: 100, toolBonus: 10 }) },
        };
        // No listing at the level at all, so the run is the only route
        const recipe = { upgradeItemHrid: '/items/plain_spear', retainAllEnhancement: true };

        expect(upgradeBaseRoute(recipe, 12, () => 300_000_000).level).toBe(0);
    });

    test('a base already in the bag at the level is still a bill about that level', () => {
        game.inventory.push({ itemHrid: '/items/plain_spear', count: 1, enhancementLevel: 12 });
        const recipe = { upgradeItemHrid: '/items/plain_spear', retainAllEnhancement: true };

        expect(upgradeBaseRoute(recipe, 12, () => 300_000_000)).toEqual({ cost: 0, level: 12 });
    });

    test('the Missing Mats button asks for the base at the level the card costed', async () => {
        game.prices['/items/plain_spear:12'] = { ask: 500_000_000, bid: 450_000_000 };
        watchRefinedAt12();
        equipmentSavingsPanel.show();

        clickMissingMats();

        await vi.waitFor(() => expect(openCalls).toHaveLength(1));
        expect(openCalls[0]).toMatchObject(['/actions/refine', 1, { upgradeItemLevel: 12 }]);
    });

    test('a plain craft still opens the +0 bill it always did', async () => {
        watchTarget('/items/refined_spear');
        toggleCrafting('/items/refined_spear');
        equipmentSavingsPanel.show();

        clickMissingMats();

        await vi.waitFor(() => expect(openCalls).toHaveLength(1));
        expect(openCalls[0]).toMatchObject(['/actions/refine', 1, { upgradeItemLevel: 0 }]);
    });

    test('the icon and the name open the level the row is about, not the base item', () => {
        watchRefinedAt12();
        equipmentSavingsPanel.show();

        for (const element of equipmentSavingsPanel.panel.querySelectorAll('[title="Open in the marketplace"]')) {
            element.click();
        }

        expect(game.navigations.length).toBeGreaterThan(0);
        for (const navigation of game.navigations) {
            expect(navigation).toEqual({ itemHrid: '/items/refined_spear', enhancementLevel: 12 });
        }
    });

    test('an unenhanced row still opens the plain listing', () => {
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();

        for (const element of equipmentSavingsPanel.panel.querySelectorAll('[title="Open in the marketplace"]')) {
            element.click();
        }

        expect(game.navigations.length).toBeGreaterThan(0);
        for (const navigation of game.navigations) {
            expect(navigation.enhancementLevel).toBe(0);
        }
    });
});

describe('the base a refinement recipe consumes is priced at the output level', () => {
    const priceBase = () => 10_000_000; // a fresh +0

    test('a plain upgrade recipe: any owned copy is free, missing costs a +0', () => {
        const recipe = { upgradeItemHrid: '/items/spear', retainAllEnhancement: false };
        game.inventory = [{ itemHrid: '/items/spear', count: 1, enhancementLevel: 0 }];
        expect(upgradeBaseCost(recipe, 12, priceBase)).toBe(0);

        game.inventory = [];
        expect(upgradeBaseCost(recipe, 12, priceBase)).toBe(10_000_000);
    });

    test('retainAllEnhancement: a +0 in the bag is a starting point, not a free base', () => {
        const recipe = { upgradeItemHrid: '/items/spear', retainAllEnhancement: true };
        game.details['/items/spear'] = {
            name: 'Spear',
            itemLevel: 90,
            enhancementCosts: [{ itemHrid: '/items/shard', count: 2 }],
        };
        game.prices['/items/shard:0'] = { ask: 1000, bid: 900 };
        game.inventory = [{ itemHrid: '/items/spear', count: 1, enhancementLevel: 0 }];
        window.Toolasha = {
            Utils: {
                enhancementCalculator: {
                    calculateEnhancement: () => ({ attempts: 200, protectionCount: 0 }),
                },
                enhancementConfig: {
                    getAutoDetectedParams: () => ({ enhancingLevel: 100, toolBonus: 10 }),
                },
            },
        };

        const cost = upgradeBaseCost(recipe, 5, priceBase);
        // The bag copy is the start of the enhance run - a run, not zero, and
        // not a fresh +0 on top
        expect(cost).toBeGreaterThan(0);
        expect(cost).toBeLessThan(10_000_000);
        expect(cost).toBe(enhancementCost('/items/spear', 5, 0));
    });

    test('retainAllEnhancement: a copy already at the level is simply consumed', () => {
        const recipe = { upgradeItemHrid: '/items/spear', retainAllEnhancement: true };
        game.inventory = [{ itemHrid: '/items/spear', count: 1, enhancementLevel: 12 }];
        expect(upgradeBaseCost(recipe, 12, priceBase)).toBe(0);
    });

    test('retainAllEnhancement: a listed base at the level competes with the enhance run', () => {
        const recipe = { upgradeItemHrid: '/items/spear', retainAllEnhancement: true };
        game.details['/items/spear'] = {
            name: 'Spear',
            itemLevel: 90,
            enhancementCosts: [{ itemHrid: '/items/shard', count: 2 }],
        };
        game.prices['/items/shard:0'] = { ask: 1000, bid: 900 };
        game.inventory = [];
        game.prices['/items/spear:5'] = { ask: 1, bid: 1 }; // absurdly cheap direct listing
        expect(upgradeBaseCost(recipe, 5, priceBase)).toBe(1);
    });
});

describe('a retaining craft compares both base routes by real cost', () => {
    const BASE = '/items/plain_spear';
    const TARGET = '/items/refined_spear';
    const M = 1_000_000;
    const craftRow = () => watchedTargets()[0].routes.find((route) => route.id === 'craft');
    let bills;

    beforeEach(() => {
        game.equipment = new Map();
        game.inventory.push({ itemHrid: BASE, enhancementLevel: 12, count: 3 });
        game.actions['/actions/refine'].retainAllEnhancement = true;
        game.actions['/actions/refine'].inputItems = [{ itemHrid: '/items/shard', count: 20 }];
        game.details[BASE].itemLevel = 90;
        game.details[BASE].enhancementCosts = [{ itemHrid: '/items/shard', count: 1 }];
        // 100M after tax, 80M to enhance, 150M to buy the required base, 20M ingredients.
        game.prices[`${BASE}:12`] = { ask: 120 * M, bid: 104_166_667 };
        game.prices[`${BASE}:13`] = { ask: 150 * M, bid: 130 * M };
        game.prices[`${TARGET}:13`] = { ask: 180 * M, bid: 170 * M };
        bills = [];
        window.Toolasha = {
            Utils: {
                enhancementCalculator: {
                    calculateEnhancement: () => ({ attempts: 80, protectionCount: 0 }),
                },
                enhancementConfig: {
                    getAutoDetectedParams: () => ({ enhancingLevel: 100, toolBonus: 10 }),
                },
            },
            Actions: {
                missingMaterialsButton: {
                    openMissingMaterials: (...args) => bills.push(args),
                },
            },
        };
        watchTarget(TARGET, 13);
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    test.each([false, true])('buys the base rather than losing a valuable owned copy (planner: %s)', (planner) => {
        if (planner) {
            window.Toolasha.Actions.craftingPlanCalculator = plannerOf((itemHrid, count) => ({
                itemHrid,
                strategy: 'buy',
                buyPrice: game.prices[`${itemHrid}:0`]?.ask,
                totalCost: game.prices[`${itemHrid}:0`]?.ask * count,
                children: [],
            }));
        }
        expect(enhancementCost(BASE, 13, 12)).toBe(80 * M);
        const [target] = watchedTargets();
        expect(target).toMatchObject({ route: 'craft', cost: 170 * M, realCost: 170 * M, upgradeBaseLevel: 13 });
        expect(craftRow()).toMatchObject({ cash: 170 * M, real: 170 * M, priced: true });
    });

    test('both base routes follow a changed pricing mode on the next pass', () => {
        expect(watchedTargets()[0].cost).toBe(170 * M);
        game.profitMode = 'patientBuy';
        // Bid-side buys: 130M base plus 18M materials, rather than a 72M run plus a 100M sale.
        expect(watchedTargets()[0]).toMatchObject({
            route: 'craft',
            cost: 148 * M,
            realCost: 148 * M,
            upgradeBaseLevel: 13,
        });
    });

    test('a craft pin and Prefer Craft use the same cheapest real base', () => {
        game.prices[`${TARGET}:13`].ask = 160 * M;
        expect(watchedTargets()[0].route).toBe('buy');
        game.routePreference = 'craft';
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 170 * M, upgradeBaseLevel: 13 });
        game.routePreference = 'auto';
        setRoutePin(TARGET, 13, 'craft');
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 170 * M, upgradeBaseLevel: 13 });
    });

    test('the selected base level reaches the Missing Mats marketplace', async () => {
        equipmentSavingsPanel.show();
        expect(text()).not.toContain(FAILED);
        const button = Array.from(equipmentSavingsPanel.panel.querySelectorAll('button')).find((element) =>
            /^(Missing Mats Marketplace|Next: buy )/.test(element.textContent)
        );
        expect(button).toBeTruthy();
        button.click();
        await vi.waitFor(() => expect(bills).toHaveLength(1));
        expect(bills[0]).toMatchObject(['/actions/refine', 1, { upgradeItemLevel: 13 }]);
    });

    test('the craft caption names the selected bought base, then the owned enhance route', () => {
        setRoutePin(TARGET, 13, 'craft');
        equipmentSavingsPanel.show();
        expect(text()).toContain('buy a +13 base, counted in');
        expect(text()).not.toContain('enhance yours');
        game.prices[`${BASE}:12`].bid = 10 * M;
        equipmentSavingsPanel.render();
        expect(text()).toContain('enhance owned +12 to +13; enhancement inputs included');
        expect(text()).not.toContain('buy a +13 base');
        expect(text()).not.toContain(FAILED);
    });

    test('buying the base leaves the worn copy available for the trade-in', () => {
        game.inventory = [{ itemHrid: BASE, enhancementLevel: 12, itemLocationHrid: '/item_locations/main_hand' }];
        game.equipment = new Map([['/item_locations/main_hand', { itemHrid: BASE, enhancementLevel: 12 }]]);
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 70 * M, realCost: 70 * M });
        setNoSell(true);
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 170 * M, realCost: 170 * M });
    });

    test('an unrelated worn trade-in is applied once, including when cash clamps to zero', () => {
        game.equipment = new Map([['/item_locations/main_hand', { itemHrid: '/items/cheese_sword' }]]);
        game.prices['/items/cheese_sword:0'].bid = 208_333_334; // 200M after tax
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 0, realCost: -30 * M });
        expect(craftRow()).toMatchObject({ cash: 0, real: -30 * M });
    });

    test('kept worn base without a sale quote retains unknown real cost after shared accounting', () => {
        game.inventory = [{ itemHrid: BASE, enhancementLevel: 12, itemLocationHrid: '/item_locations/main_hand' }];
        game.equipment = new Map([['/item_locations/main_hand', { itemHrid: BASE, enhancementLevel: 12 }]]);
        game.prices[`${BASE}:12`].bid = 0;
        game.prices[`${BASE}:13`].ask = 0;
        setNoSell(true);
        expect(watchedTargets()[0]).toMatchObject({ route: 'buy', cost: 180 * M });
        expect(craftRow()).toMatchObject({ cash: 100 * M, real: null, priced: false });
        game.routePreference = 'craft';
        expect(watchedTargets()[0].route).toBe('buy');
        setRoutePin(TARGET, 13, 'craft');
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 100 * M, realCost: null });
    });

    test('an unknown owned sale does not hide a fully priced bought-base craft', () => {
        game.prices[`${BASE}:12`].bid = 0;
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 170 * M, realCost: 170 * M });
    });

    test('a real-cost tie keeps the directly shoppable base', () => {
        game.prices[`${BASE}:13`].ask = 180 * M;
        game.prices[`${TARGET}:13`].ask = 250 * M;
        expect(watchedTargets()[0]).toMatchObject({ route: 'craft', cost: 200 * M, upgradeBaseLevel: 13 });
    });

    test('a changed owned sale recomputes which base is cheapest', () => {
        expect(watchedTargets()[0].upgradeBaseLevel).toBe(13);
        game.prices[`${BASE}:12`].bid = 10 * M;
        expect(watchedTargets()[0]).toMatchObject({
            route: 'craft',
            cost: 100 * M,
            realCost: 109_600_000,
            upgradeBaseLevel: 0,
        });
    });

    test('tea alternatives preserve the cheapest real base route, not the cheapest cash route', () => {
        Object.assign(game.actions['/actions/refine'], {
            type: '/action_types/cheesesmithing',
            levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 60 },
        });
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 65 }];
        game.details['/items/artisan_tea'] = {
            consumableDetail: {
                buffs: [
                    { typeHrid: '/buff_types/action_level', flatBoost: 6 },
                    { typeHrid: '/buff_types/artisan', flatBoost: 0.1 },
                ],
            },
        };
        game.details['/items/ultra_cheesesmithing_tea'] = {
            name: 'Ultra Cheesesmithing Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 8 }] },
        };
        game.details['/items/pouch'] = { equipmentDetail: { combatStats: { drinkSlots: 2 } } };
        game.equipment.set('/item_locations/pouch', { itemHrid: '/items/pouch' });
        game.drinks = [{ itemHrid: '/items/artisan_tea' }];
        game.inventory.push({ itemHrid: '/items/artisan_tea', count: 3 });
        game.artisan = 0.1;

        const [target] = watchedTargets();
        expect(target.route).toBe('buy');
        expect(craftRow()).toMatchObject({ cash: 168 * M, real: 168 * M, eligibility: { status: 'blocked' } });
        expect(craftRow().alternatives).toEqual([
            expect.objectContaining({
                label: 'Requires Ultra Cheesesmithing Tea',
                materialsCost: 168 * M,
                realCost: 168 * M,
            }),
            expect.objectContaining({ label: 'Without Artisan', materialsCost: 170 * M, realCost: 170 * M }),
        ]);
        setRoutePin(TARGET, 13, 'craft');
        expect(watchedTargets()[0]).toMatchObject({ cost: 168 * M, upgradeBaseLevel: 13 });
    });

    test('without a base listing, a pinned unpriced owned run retains its known cash', () => {
        game.prices[`${BASE}:13`].ask = 0;
        game.prices[`${BASE}:12`].bid = 0;
        expect(watchedTargets()[0].route).toBe('buy');
        setRoutePin(TARGET, 13, 'craft');
        expect(watchedTargets()[0]).toMatchObject({
            route: 'craft',
            cost: 100 * M,
            realCost: null,
            upgradeBaseLevel: 0,
        });
        expect(craftRow()).toMatchObject({ cash: 100 * M, real: null, priced: false });
    });
});

/**
 * The tile's `version()`.
 *
 * The overlay panel redraws every visible tile once a second, and skips a row's
 * whole render when its `version()` comes back unchanged. This tile is the
 * expensive one — a loadout resolved per target, the action map scanned for a
 * recipe, an enhancement run priced — so the memo is worth a lot and a memo that
 * misses an input is worth less than nothing: it would leave a price on screen
 * that the market has moved past.
 *
 * So each test below moves exactly one of the things the render reads.
 */
describe('the Equipment Watch tile summarises its own inputs', () => {
    const tile = () => rowsByKey.get('equipmentWatch');
    const version = () => tile().version();

    const fire = (event) => (game.gameListeners[event] || []).forEach((handler) => handler({}));

    test('nothing watched is one settled version, and a blank tile', () => {
        expect(version()).toBe('blank');
        expect(version()).toBe(version());

        const container = document.createElement('div');
        tile().render(container);
        expect(container.textContent.trim()).toBe('');
    });

    test('a list with nothing priced is not drawn as affordable', () => {
        game.prices = {};
        watchTarget('/items/holy_sword', 0);

        const container = document.createElement('div');
        tile().render(container);

        expect(container.textContent).toContain('1 unpriced');
        expect(container.textContent).not.toContain('All affordable');
        expect(container.textContent).not.toContain('100.0%');
        expect(container.title).not.toContain('affordable now');
    });

    test('a list with nothing priced has no progress for the panel to draw either', () => {
        game.prices = {};
        watchTarget('/items/holy_sword', 0);

        expect(everything()).toMatchObject({ fraction: null, affordable: false, unpriced: 1 });
    });

    test('an affordable piece beside an unpriced one says how many are unpriced', () => {
        game.prices = { '/items/holy_sword:0': { ask: 1, bid: 1 } };
        watchTarget('/items/holy_sword', 0);
        watchTarget('/items/rough_boots', 0);

        const container = document.createElement('div');
        tile().render(container);

        expect(container.textContent).not.toContain('All affordable');
    });

    test('adding, pinning and dropping a target each move it', () => {
        const empty = version();

        watchTarget('/items/holy_sword', 0);
        const watched = version();
        expect(watched).not.toBe(empty);

        // The same list read twice is the same version — that is the whole
        // point, and the thing the render is spared
        expect(version()).toBe(watched);

        // The pin decides which of several targets the tile shows
        selectTarget('/items/holy_sword');
        expect(version()).not.toBe(watched);
    });

    test('a changed profit mode or custom price moves it: both change what the run costs', () => {
        watchTarget('/items/holy_sword', 0);
        const before = version();

        game.profitMode = 'optimistic';
        const afterMode = version();
        expect(afterMode).not.toBe(before);

        game.customVersion++;
        expect(version()).not.toBe(afterMode);
    });

    test('the trade-in switch moves it, because it changes every figure on the tile', () => {
        watchTarget('/items/holy_sword', 0);
        const before = version();

        setNoSell(true);
        expect(version()).not.toBe(before);
    });

    test('a different enhancement of the same piece is a different purchase', () => {
        watchTarget('/items/holy_sword', 0);
        const plain = version();

        watchTarget('/items/holy_sword', 10);
        expect(version()).not.toBe(plain);
    });

    test('an ability goal is on the list too', async () => {
        const before = version();
        await watchAbility('/abilities/fierce_aura', 46, 1_000_000);
        expect(version()).not.toBe(before);
    });

    test('a new price feed moves it, even though nothing was edited', () => {
        watchTarget('/items/holy_sword', 0);
        const before = version();

        // Every figure on the tile is a price or a difference of prices
        game.priceListeners.forEach((handler) => handler());
        expect(version()).not.toBe(before);
    });

    test('what the game says about coins, gear and levels moves it', () => {
        watchTarget('/items/holy_sword', 0);

        // Each of these can change a cost without anything being edited: coins
        // and inventory decide the shortfall, worn gear the trade-in, levels and
        // buffs the price of an enhancement run
        for (const event of ['items_updated', 'skills_updated', 'house_rooms_updated', 'community_buffs_updated']) {
            const before = version();
            fire(event);
            expect(version(), `${event} should move the version`).not.toBe(before);
        }
    });

    test('a rendered tile still shows what the list says after an edit', () => {
        // The memo is only as good as the render it gates: a version that moved
        // has to be followed by a tile that says the new thing
        game.prices['/items/holy_sword:0'] = { ask: 1_000_000_000, bid: 900_000_000 };
        game.prices['/items/rough_boots:0'] = { ask: 2_000_000_000, bid: 1_900_000_000 };
        watchTarget('/items/holy_sword', 0);

        const container = document.createElement('div');
        tile().render(container);
        expect(container.textContent).toContain('Holy Sword');

        watchTarget('/items/rough_boots', 0);
        selectTarget('/items/rough_boots');
        tile().render(container);
        expect(container.textContent).toContain('Rough Boots');
    });
});

describe('two levels of one piece are two targets', () => {
    test('saving for the +8 does not replace the +5', () => {
        // Keyed by item alone, the second Save for this silently took the place
        // of the first: the sword somebody was most of the way to affording
        // stopped being on the list at all
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        game.prices['/items/holy_sword:8'] = { ask: 500_000_000, bid: 450_000_000 };

        watchTarget('/items/holy_sword', 5);
        watchTarget('/items/holy_sword', 8);

        const levels = watchedTargets().map((target) => target.enhancementLevel);
        expect(levels.sort()).toEqual([5, 8]);
    });

    test('each is priced at its own level', () => {
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        game.prices['/items/holy_sword:8'] = { ask: 500_000_000, bid: 450_000_000 };

        watchTarget('/items/holy_sword', 5);
        watchTarget('/items/holy_sword', 8);

        const byLevel = Object.fromEntries(watchedTargets().map((target) => [target.enhancementLevel, target.cost]));
        // Each less the 40M the worn cheese sword trades in for
        expect(byLevel[5]).toBe(161_600_000);
        expect(byLevel[8]).toBe(461_600_000);
    });

    test('stopping one leaves the other', () => {
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        game.prices['/items/holy_sword:8'] = { ask: 500_000_000, bid: 450_000_000 };

        watchTarget('/items/holy_sword', 5);
        watchTarget('/items/holy_sword', 8);
        unwatchTarget('/items/holy_sword', 5);

        expect(isTargeted('/items/holy_sword', 5)).toBe(false);
        expect(isTargeted('/items/holy_sword', 8)).toBe(true);
        expect(watchedTargets()).toHaveLength(1);
    });

    test('the per-target switches belong to the level they were set on', () => {
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        game.prices['/items/holy_sword:8'] = { ask: 500_000_000, bid: 450_000_000 };

        watchTarget('/items/holy_sword', 5);
        watchTarget('/items/holy_sword', 8);
        cycleTargetNoSell('/items/holy_sword', 8); // always sells

        setNoSell(true);
        const byLevel = Object.fromEntries(watchedTargets().map((target) => [target.enhancementLevel, target.noSell]));
        expect(byLevel[5]).toBe(true);
        expect(byLevel[8]).toBe(false);
    });

    test('what is written back carries both, under keys that tell them apart', async () => {
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        game.prices['/items/holy_sword:8'] = { ask: 500_000_000, bid: 450_000_000 };

        watchTarget('/items/holy_sword', 5);
        watchTarget('/items/holy_sword', 8);
        await flushSavingsWrites();

        const last = game.writes[game.writes.length - 1];
        expect(Object.keys(last.value.targets).sort()).toEqual(['/items/holy_sword::5', '/items/holy_sword::8']);
    });
});

describe('a card added from the upgrade advisor', () => {
    test('is costed live like any card, and keeps the quote only for reference', () => {
        // The quote was frozen when Watch was pressed and ignored the route chip
        watchTarget('/items/holy_sword', 0, { cost: 44_000_000, costSource: 'market' });

        const [target] = watchedTargets();
        expect(target.cost).toBe(61_600_000);
        expect(target.quotedCost).toBe(44_000_000);
        expect(target.quotedFrom).toBe('market');
        expect(target.route).toBe('buy');
        expect(target.routes.length).toBeGreaterThan(0);
    });

    test('the card names the advisor figure as the one from when it was added', () => {
        watchTarget('/items/holy_sword', 0, { cost: 44_000_000, costSource: 'market' });
        equipmentSavingsPanel.show();

        expect(text()).toContain('Upgrade advisor when added (market)');
        expect(text()).toContain('44,000,000');
        expect(equipmentSavingsPanel.panel.querySelector('[data-target-route]')).toBeTruthy();
        expect(text()).not.toContain(FAILED);
    });

    test('no quote leaves the module costing it as it always did', () => {
        watchTarget('/items/holy_sword', 0);

        const [target] = watchedTargets();
        expect(target.cost).toBe(61_600_000);
        expect(target.quotedCost).toBeNull();
    });

    test('a caller that could not price it saves an unpriced target, not a free one', () => {
        watchTarget('/items/holy_sword', 0, { cost: null, costSource: 'market' });

        const [target] = watchedTargets();
        // Falls back to what this module can work out, rather than to zero
        expect(target.cost).toBe(61_600_000);
        expect(target.quotedCost).toBeNull();
    });
});

describe('a list written before the key carried the level', () => {
    /**
     * Fire the event the module reloads on, and let the read settle.
     * @returns {Promise<void>}
     */
    async function reloadCharacter() {
        // The listeners are the module's own `reload`, so awaiting what they
        // return is awaiting the read rather than guessing at how many ticks
        // it takes
        await Promise.all((game.gameListeners.character_initialized || []).map((handler) => handler({})));
        await flushSavingsWrites();
    }

    test('a +5 filed under the bare hrid comes back as a +5 target', async () => {
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        // What an older build wrote: the level inside the entry, the key bare
        game.stored = { targets: { '/items/holy_sword': { enhancementLevel: 5, mode: 'ladder' } } };

        await reloadCharacter();

        const [target] = watchedTargets();
        expect(target.itemHrid).toBe('/items/holy_sword');
        expect(target.enhancementLevel).toBe(5);
        // Nothing on the entry is lost on the way through
        expect(isLaddering('/items/holy_sword', 5)).toBe(true);
    });

    test('the migrated target can be joined by another level rather than replaced', async () => {
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        game.prices['/items/holy_sword:8'] = { ask: 500_000_000, bid: 450_000_000 };
        game.stored = { targets: { '/items/holy_sword': { enhancementLevel: 5 } } };

        await reloadCharacter();
        watchTarget('/items/holy_sword', 8);

        expect(
            watchedTargets()
                .map((target) => target.enhancementLevel)
                .sort()
        ).toEqual([5, 8]);
    });

    test('the pin follows the target it was pinned to', async () => {
        game.prices['/items/holy_sword:5'] = { ask: 200_000_000, bid: 180_000_000 };
        game.stored = {
            targets: { '/items/holy_sword': { enhancementLevel: 5 } },
            selected: '/items/holy_sword',
        };

        await reloadCharacter();
        equipmentSavingsPanel.show();

        expect(text()).toContain('Holy Sword');
        expect(text()).not.toContain(FAILED);
    });
});

describe('what one redraw costs', () => {
    // The equipmentWatch tile redraws whenever the game moves — a loot tick is
    // enough — and a live pformance export had `overlayRow:equipmentWatch` at
    // 77ms, the largest single piece of work in its five-second window. Almost
    // all of it was the protect-from sweep, run from scratch on every redraw:
    // one Markov chain per protect-from level of every climb, twice a target
    // (the run and the ladder's run). The sweep reads nothing but the bench,
    // the material price and the protection price, and a loot tick moves none
    // of the three.
    let sweeps = 0;
    let benches = 0;

    beforeEach(async () => {
        globalThis.math = await import('mathjs');
        const { calculateEnhancement } = await import('../../utils/enhancement-calculator.js');
        sweeps = 0;
        benches = 0;

        for (const hrid of ['/items/first_cape', '/items/second_cape']) {
            game.details[hrid] = {
                name: hrid.split('/').pop(),
                itemLevel: 50,
                enhancementCosts: [{ itemHrid: '/items/shard', count: 1 }],
                equipmentDetail: { type: '/equipment_types/back' },
            };
        }
        game.details['/items/mirror_of_protection'] = { name: 'Mirror of Protection', sellPrice: 240_000 };
        game.prices['/items/mirror_of_protection:0'] = { ask: 240_000, bid: 220_000 };
        game.inventory.push(
            { itemHrid: '/items/first_cape', itemLocationHrid: '/item_locations/back', count: 1, enhancementLevel: 3 },
            {
                itemHrid: '/items/second_cape',
                itemLocationHrid: '/item_locations/inventory',
                count: 1,
                enhancementLevel: 2,
            }
        );

        window.Toolasha = {
            Utils: {
                enhancementCalculator: {
                    calculateEnhancement: (...args) => {
                        sweeps++;
                        return calculateEnhancement(...args);
                    },
                },
                enhancementConfig: {
                    getAutoDetectedParams: () => {
                        benches++;
                        return {
                            enhancingLevel: 84,
                            toolBonus: 4,
                            speedBonus: 0,
                            teas: { blessed: false },
                            guzzlingBonus: 1,
                        };
                    },
                },
            },
        };
    }, 30_000);

    afterEach(() => {
        delete window.Toolasha;
        delete globalThis.math;
    });

    test('a redraw nothing moved sweeps nothing, and reports the same figures', () => {
        watchTarget('/items/first_cape', 7);
        watchTarget('/items/second_cape', 7);

        const first = everything();
        expect(sweeps).toBeGreaterThan(0);
        const swept = sweeps;

        // The output-identical half: the second and third passes are served
        // from the cache, and what they report has to be what the sweep said
        expect(everything()).toEqual(first);
        expect(everything()).toEqual(first);
        expect(sweeps).toBe(swept);
    }, 30_000);

    test('a moved material price sweeps again rather than quoting the old run', () => {
        watchTarget('/items/first_cape', 7);

        const before = watchedTargets()[0].cost;
        const swept = sweeps;

        game.prices['/items/shard:0'] = { ask: 4_000_000, bid: 3_600_000 };
        const after = watchedTargets()[0].cost;

        expect(sweeps).toBeGreaterThan(swept);
        expect(after).toBeGreaterThan(before);
    }, 30_000);

    test('the bench is resolved once a target, not once a figure', () => {
        watchTarget('/items/first_cape', 7);
        watchTarget('/items/second_cape', 7);

        // Warm first: this is about the repetition inside one pass, not about
        // the sweep cache under it
        everything();
        benches = 0;
        everything();

        // Three resolutions a target before this: the direct run, the ladder's
        // run, and the chip naming the bench on the card
        expect(benches).toBeLessThanOrEqual(2);
    }, 30_000);
});

describe("the Philosopher's Mirror build as a route", () => {
    // The maintainer's case: Furious Spear ★ +13. The game makes a ★+13 from the ★+12 it runs on, an
    // unrefined Furious Spear +11 (baseItemHrids[0]) and a mirror. Prices are the ones off the enhancement tooltip.
    const REFINED = '/items/furious_spear_refined';
    const PLAIN = '/items/furious_spear';
    const MIRROR = '/items/philosophers_mirror';
    const bills = [];
    const craftBills = [];

    // What the game's sale tax leaves of a bid, floored to whole coins (the repo's own rate, not a copy of it)
    const afterTax = (bid) => Math.floor(calculatePriceAfterTax(bid));

    beforeEach(() => {
        bills.length = 0;
        craftBills.length = 0;
        window.Toolasha = {
            Actions: {
                missingMaterialsButton: {
                    openMaterialsList: (...args) => bills.push(args),
                    openMissingMaterials: (...args) => craftBills.push(args),
                },
            },
        };
        game.equipment = new Map();
        game.details[PLAIN] = {
            name: 'Furious Spear',
            isTradable: true,
            equipmentDetail: { type: '/equipment_types/main_hand' },
        };
        game.details[REFINED] = {
            name: 'Furious Spear ★',
            equipmentDetail: { type: '/equipment_types/main_hand' },
            baseItemHrids: [PLAIN],
        };
        game.details[MIRROR] = { name: "Philosopher's Mirror" };
        game.prices[`${MIRROR}:0`] = { ask: 612_500_000, bid: 560_000_000 };
        game.prices[`${REFINED}:13`] = { ask: 5_000_000_000, bid: 4_500_000_000 };
        game.prices[`${REFINED}:12`] = { ask: 2_320_000_000, bid: 2_080_000_000 };
        game.prices[`${PLAIN}:11`] = { ask: 940_000_000, bid: 900_000_000 };
        game.prices[`${PLAIN}:13`] = { ask: 4_000_000_000, bid: 3_700_000_000 };
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    // The refinement that makes a ★ from a plain piece at the same level: a craft route for the card
    const addRefine = () => {
        game.actions['/actions/refine_furious'] = {
            outputItems: [{ itemHrid: REFINED, count: 1 }],
            inputItems: [{ itemHrid: '/items/shard', count: 266 }],
            upgradeItemHrid: PLAIN,
            retainAllEnhancement: true,
        };
    };
    const own = (itemHrid, enhancementLevel, location = '/item_locations/inventory') =>
        game.inventory.push({ itemHrid, enhancementLevel, count: 1, itemLocationHrid: location });
    const only = () => watchedTargets()[0];

    test('combined Watch warning and Mirror shopping retain the consumed source across redraws', async () => {
        const worn = { itemHrid: REFINED, enhancementLevel: 12 };
        game.skills = [{ skillHrid: '/skills/defense', level: 88 }];
        game.details[REFINED].equipmentDetail.levelRequirements = [{ skillHrid: '/skills/defense', level: 95 }];
        game.equipment = new Map([['/item_locations/main_hand', worn]]);
        game.inventory = [
            { ...worn, count: 3, itemLocationHrid: '/item_locations/inventory' },
            { ...worn, itemLocationHrid: '/item_locations/main_hand' },
        ];
        const original = structuredClone(game.inventory);
        try {
            watchTarget(REFINED, 13);
            setRoutePin(REFINED, 13, 'mirror');
            const quote = only();
            equipmentSavingsPanel.show();
            const openBill = async () => {
                equipmentSavingsPanel.panel.querySelector('[data-mirror-bill]').click();
                await Promise.resolve();
            };
            expect(text()).toContain('Needs Defense 95 (you: 88)');
            expect(text()).toContain('Selling other gear');
            expect(text()).toContain('Sells your worn Furious Spear ★ +12');
            await openBill();

            game.skills[0].level = 95;
            equipmentSavingsPanel.render();
            expect(text()).not.toContain('Needs Defense');
            expect(text()).toContain('Selling other gear');
            expect(text()).not.toContain(FAILED);
            await openBill();

            expect(bills).toHaveLength(2);
            for (const [lines, options] of bills) {
                expect(lines).toEqual([
                    { itemHrid: PLAIN, enhancementLevel: 11, count: 1 },
                    { itemHrid: MIRROR, count: 1 },
                ]);
                expect(options).toEqual({
                    enhancing: REFINED,
                    claimedBy: [`equipmentWatch:${REFINED}::13`],
                    ownedInputs: [
                        {
                            itemHrid: REFINED,
                            enhancementLevel: 12,
                            count: 1,
                            sourceLocation: '/item_locations/inventory',
                        },
                    ],
                });
            }
            expect(only().cost).toBe(quote.cost);
            expect(only().realCost).toBe(quote.realCost);
            expect(game.inventory).toEqual(original);
        } finally {
            game.skills = null;
        }
    });

    test('neither input owned: both bought at ask, the mirror wins when the listing is dearer', () => {
        watchTarget(REFINED, 13);
        const target = only();

        expect(target.route).toBe('mirror');
        expect(target.cost).toBe(2_320_000_000 + 940_000_000 + 612_500_000);
        expect(target.realCost).toBe(target.cost);
        expect(target.mirrorBuild.inputs.map((input) => input.owned)).toEqual([false, false]);
    });

    test('it loses when the listing is cheaper, and the card still offers it as the alternative', () => {
        game.prices[`${REFINED}:13`] = { ask: 3_000_000_000, bid: 2_800_000_000 };
        watchTarget(REFINED, 13);
        const target = only();

        expect(target.route).toBe('buy');
        expect(target.cost).toBe(3_000_000_000);
        equipmentSavingsPanel.show();
        expect(text()).toContain('Mirror');
        expect(text()).toContain('▸ Buy');
        expect(text()).not.toContain(FAILED);
    });

    test('an owned copy it consumes is charged at its after-tax bid, never as free', () => {
        own(REFINED, 12);
        game.prices[`${REFINED}:13`] = { ask: 3_500_000_000, bid: 3_000_000_000 };
        watchTarget(REFINED, 13);
        const target = only();

        const sale = afterTax(2_080_000_000);
        // 940M + 612.5M of coins is far under the 3.5B listing, but the build gives up the +12 sale
        // (2.04B) too: 3.59B of real cost, dearer than the listing, so the listing stands
        expect(target.mirrorBuild.coins).toBe(940_000_000 + 612_500_000);
        expect(target.mirrorBuild.forgone).toBe(sale);
        expect(target.mirrorBuild.real).toBe(940_000_000 + 612_500_000 + sale);
        expect(target.route).toBe('buy');
        expect(target.cost).toBe(3_500_000_000);
    });

    test('when it wins with an owned copy, cost is the coins to find and realCost counts the sale', () => {
        own(REFINED, 12);
        game.prices[`${REFINED}:13`] = { ask: 3_800_000_000, bid: 3_500_000_000 };
        watchTarget(REFINED, 13);
        const target = only();
        const sale = afterTax(2_080_000_000);

        expect(target.route).toBe('mirror');
        expect(target.cost).toBe(940_000_000 + 612_500_000);
        expect(target.realCost).toBe(940_000_000 + 612_500_000 + sale);
        equipmentSavingsPanel.show();
        expect(text()).toContain('Mirror build:');
        expect(text()).toContain('gives up');
        expect(text()).toContain('real cost');
        expect(text()).not.toContain(FAILED);
    });

    test('both inputs owned: only the mirror is bought, both sales are given up', () => {
        own(REFINED, 12);
        own(PLAIN, 11);
        watchTarget(REFINED, 13);
        const build = only().mirrorBuild;

        expect(build.coins).toBe(612_500_000);
        expect(build.forgone).toBe(afterTax(2_080_000_000) + afterTax(900_000_000));
        expect(build.bill).toEqual([{ itemHrid: MIRROR, count: 1 }]);
    });

    test('Mirror prerequisites distinguish a consumed bag stack from a separately sold worn copy', () => {
        const worn = { itemHrid: REFINED, enhancementLevel: 12 };
        game.inventory = [
            { ...worn, count: 3, itemLocationHrid: '/item_locations/inventory' },
            { ...worn, itemLocationHrid: '/item_locations/main_hand' },
            { itemHrid: PLAIN, enhancementLevel: 11, count: 3, itemLocationHrid: '/item_locations/inventory' },
        ];
        const original = structuredClone(game.inventory);
        const build = mirrorBuildRoute(REFINED, 13, { worn });
        expect(build.ownedInputs).toEqual([
            { itemHrid: REFINED, enhancementLevel: 12, count: 1, sourceLocation: '/item_locations/inventory' },
            { itemHrid: PLAIN, enhancementLevel: 11, count: 1, sourceLocation: '/item_locations/inventory' },
        ]);
        expect(build.wornConsumed).toBe(false);
        expect(build.cash).toBe(Math.max(0, build.coins - afterTax(2_080_000_000)));
        expect(build.real).toBe(build.coins + afterTax(900_000_000));
        expect(game.inventory).toEqual(original);
    });

    test('a worn piece the build consumes is not also traded in', () => {
        own(REFINED, 12, '/item_locations/main_hand');
        const worn = { itemHrid: REFINED, enhancementLevel: 12 };
        game.equipment = new Map([['/item_locations/main_hand', worn]]);
        const build = mirrorBuildRoute(REFINED, 13, { worn });

        expect(build.wornConsumed).toBe(true);
        expect(build.ownedInputs).toEqual([
            {
                itemHrid: REFINED,
                enhancementLevel: 12,
                count: 1,
                sourceLocation: '/item_locations/main_hand',
            },
        ]);
        // No trade-in credit against the coins: the worn piece cannot be sold and mirrored
        expect(build.cash).toBe(940_000_000 + 612_500_000);
        // Selling it is the baseline the listing route nets, so it cancels out of the real cost
        expect(build.real).toBe(940_000_000 + 612_500_000);
        // Keeping the old piece: no baseline sale, so the consumed copy is a real charge
        const keeping = mirrorBuildRoute(REFINED, 13, { worn, noSell: true });
        expect(keeping.real).toBe(940_000_000 + 612_500_000 + afterTax(2_080_000_000));
    });

    test('a listed copy cannot be consumed, so the input is bought', () => {
        own(REFINED, 12, '/item_locations/market_listing');
        const build = mirrorBuildRoute(REFINED, 13);

        expect(build.inputs[0].owned).toBe(false);
        expect(build.coins).toBe(2_320_000_000 + 940_000_000 + 612_500_000);
    });

    test('a bought input with no ask makes the route unpriced', () => {
        own(REFINED, 12);
        delete game.prices[`${PLAIN}:11`];
        expect(mirrorBuildRoute(REFINED, 13)).toEqual({ unpriced: true });
    });

    test('an owned copy with no bid keeps the cash, and only the real cost is unknown', () => {
        // Codex's numbers: owned +12 with no bid, +11 asking 200, mirror asking 100
        game.prices[`${REFINED}:12`] = { ask: 2_000, bid: 0 };
        game.prices[`${PLAIN}:11`] = { ask: 200, bid: 100 };
        game.prices[`${MIRROR}:0`] = { ask: 100, bid: 50 };
        own(REFINED, 12);
        const build = mirrorBuildRoute(REFINED, 13);
        expect(build.cash).toBe(300);
        expect(build.real).toBeNull();

        watchTarget(REFINED, 13);
        // Auto skips it for want of a real cost
        expect(only().route).toBe('buy');
        // A pin stands on the known cash
        setRoutePin(REFINED, 13, 'mirror');
        expect(only().route).toBe('mirror');
        expect(only().cost).toBe(300);
        expect(only().pinNote).toBe('');
        expect(only().routes.find((route) => route.id === 'mirror')).toMatchObject({
            cash: 300,
            real: null,
            priced: false,
        });
        equipmentSavingsPanel.show();
        expect(text()).toContain('no price');
        expect(text()).not.toContain(FAILED);
        // The unknown sale is said as unknown, never as a sale of 0
        const titles = [...equipmentSavingsPanel.panel.querySelectorAll('[title]')].map((el) => el.title).join('\n');
        expect(`${text()}\n${titles}`).toContain('gives up a sale with no price');
        expect(titles).toContain('(no sale price)');
        expect(`${text()}\n${titles}`).not.toMatch(/gives up (0|null) sale/);
    });

    test('not applicable: no mirror price, or a level the mirror cannot make', () => {
        expect(mirrorBuildRoute(REFINED, 2)).toBeNull();
        delete game.prices[`${MIRROR}:0`];
        expect(mirrorBuildRoute(REFINED, 13)).toBeNull();
        watchTarget(REFINED, 13);
        expect(only().route).toBe('buy');
        expect(only().cost).toBe(5_000_000_000);
    });

    test('a plain piece mirrors from its own +(L-1) and +(L-2)', () => {
        game.prices[`${PLAIN}:12`] = { ask: 1_000_000_000, bid: 900_000_000 };
        const build = mirrorBuildRoute(PLAIN, 13);

        expect(build.inputs.map((input) => [input.itemHrid, input.level])).toEqual([
            [PLAIN, 12],
            [PLAIN, 11],
        ]);
    });

    test('a crafted card names the mirror route and Missing Mats shops its inputs', async () => {
        own(REFINED, 12);
        addRefine();
        game.prices['/items/shard:0'] = { ask: 2_380_000, bid: 2_000_000 };
        watchTarget(REFINED, 13);
        const target = only();

        // 266 shards (633M) plus a +13 base at 4B is the refine route; the mirror build beats it
        expect(target.routes.map((route) => route.id)).toEqual(['buy', 'craft', 'mirror']);
        expect(target.route).toBe('mirror');

        equipmentSavingsPanel.show();
        const button = equipmentSavingsPanel.panel.querySelector('[data-mirror-bill]');
        expect(button).toBeTruthy();
        button.click();
        await Promise.resolve();

        expect(bills).toHaveLength(1);
        expect(bills[0][0]).toEqual([
            { itemHrid: PLAIN, enhancementLevel: 11, count: 1 },
            { itemHrid: MIRROR, count: 1 },
        ]);
        expect(bills[0][1]).toEqual({
            enhancing: REFINED,
            claimedBy: [`equipmentWatch:${REFINED}::13`],
            ownedInputs: [
                {
                    itemHrid: REFINED,
                    enhancementLevel: 12,
                    count: 1,
                    sourceLocation: '/item_locations/inventory',
                },
            ],
        });
    });

    test('an advisor quote does not stop the routes being compared', () => {
        watchTarget(REFINED, 13, { cost: 1_000_000_000, costSource: 'Lab' });
        const target = only();

        expect(target.route).toBe('mirror');
        expect(target.cost).not.toBe(1_000_000_000);
        expect(target.quotedCost).toBe(1_000_000_000);
    });

    describe('the route table, the chip and the preference', () => {
        const row = (target, id) => target.routes.find((route) => route.id === id);
        // Two shards a craft: 266 of them at 2.38M is 633M, and the +13 base is 4B
        const withShards = () => {
            addRefine();
            game.prices['/items/shard:0'] = { ask: 2_380_000, bid: 2_000_000 };
        };

        test('every route that applies is a row, with cash and real cost, and the chosen one is marked', () => {
            withShards();
            own(REFINED, 12);
            game.prices[`${REFINED}:13`] = { ask: 3_800_000_000, bid: 3_500_000_000 };
            watchTarget(REFINED, 13);
            const target = only();

            expect(target.routes.map((route) => route.id)).toEqual(['buy', 'craft', 'mirror']);
            expect(row(target, 'buy')).toMatchObject({ cash: 3_800_000_000, real: 3_800_000_000, chosen: false });
            // Cash is what the mirror needs in coins; real adds the +12 sale it gives up
            expect(row(target, 'mirror').cash).toBe(940_000_000 + 612_500_000);
            expect(row(target, 'mirror').real).toBe(row(target, 'mirror').cash + afterTax(2_080_000_000));
            expect(row(target, 'mirror').chosen).toBe(true);

            equipmentSavingsPanel.show();
            expect(text()).toContain('Real cost');
            expect(text()).toContain('▸ Mirror');
            expect(text()).not.toContain(FAILED);
        });

        test('a route that does not apply is left out, and one with no price says so', () => {
            // No recipe, no mirror price
            delete game.actions['/actions/refine_furious'];
            delete game.prices[`${MIRROR}:0`];
            watchTarget(REFINED, 13);
            // Craft has no recipe and is left out; the mirror applies at +13 and is listed unpriced
            expect(only().routes.map((route) => route.id)).toEqual(['buy', 'mirror']);
            expect(row(only(), 'mirror')).toMatchObject({ cash: null, real: null, priced: false });

            game.prices[`${MIRROR}:0`] = { ask: 612_500_000, bid: 560_000_000 };
            delete game.prices[`${PLAIN}:11`];
            watchTarget(REFINED, 13);
            const target = only();
            expect(row(target, 'mirror')).toMatchObject({ cash: null, real: null, priced: false });
            equipmentSavingsPanel.show();
            expect(text()).toContain('no price');
            expect(text()).not.toContain(FAILED);
        });

        test('a craftable target nobody is selling still lists Buy and Mirror, unpriced', () => {
            addRefine();
            delete game.prices[`${REFINED}:13`];
            delete game.prices[`${MIRROR}:0`];
            watchTarget(REFINED, 13);
            const target = only();

            expect(target.routes.map((route) => route.id)).toEqual(['buy', 'craft', 'mirror']);
            expect(row(target, 'buy').priced).toBe(false);
            expect(row(target, 'mirror').priced).toBe(false);
            expect(target.route).toBe('craft');
        });

        test('Auto takes the lowest real cost, not the lowest cash', () => {
            own(REFINED, 12);
            game.prices[`${REFINED}:13`] = { ask: 3_500_000_000, bid: 3_000_000_000 };
            watchTarget(REFINED, 13);
            const target = only();

            // The mirror needs far less cash, but its real cost is above the listing
            expect(row(target, 'mirror').cash).toBeLessThan(row(target, 'buy').cash);
            expect(row(target, 'mirror').real).toBeGreaterThan(row(target, 'buy').real);
            expect(target.route).toBe('buy');
        });

        test('Prefer buying, crafting or mirror overrides Auto when that route is priced', () => {
            withShards();
            game.prices[`${REFINED}:13`] = { ask: 5_000_000_000, bid: 4_500_000_000 };
            watchTarget(REFINED, 13);
            expect(only().route).toBe('mirror');

            game.routePreference = 'buy';
            expect(only().route).toBe('buy');
            expect(only().cost).toBe(5_000_000_000);

            game.routePreference = 'craft';
            expect(only().route).toBe('craft');

            // An unpriced preference falls back to Auto
            game.routePreference = 'craft';
            delete game.prices['/items/shard:0'];
            expect(only().route).toBe('mirror');
        });

        test('a card pinned to a route overrides the preference', () => {
            game.prices[`${REFINED}:13`] = { ask: 5_000_000_000, bid: 4_500_000_000 };
            watchTarget(REFINED, 13);
            game.routePreference = 'mirror';
            setRoutePin(REFINED, 13, 'buy');

            expect(only().route).toBe('buy');
            expect(only().pin).toBe('buy');
        });

        test('a pinned route with no price falls back to Auto with a note, and keeps the pin', () => {
            addRefine();
            watchTarget(REFINED, 13);
            // No shards priced, so the craft route has no price
            delete game.prices['/items/shard:0'];
            setRoutePin(REFINED, 13, 'craft');
            const target = only();

            expect(row(target, 'craft').priced).toBe(false);
            expect(target.route).toBe('mirror');
            expect(target.pinNote).toContain('Craft');
            expect(routePin(REFINED, 13)).toBe('craft');

            equipmentSavingsPanel.show();
            expect(equipmentSavingsPanel.panel.querySelector('[data-route-note]')).toBeTruthy();
            expect(equipmentSavingsPanel.panel.querySelector('[data-target-route]').textContent).toBe('Locked: Craft');
            expect(text()).not.toContain(FAILED);
        });

        test('the chip locks the route in force and goes back to Auto', () => {
            addRefine();
            watchTarget(REFINED, 13);
            equipmentSavingsPanel.show();
            const chip = () => equipmentSavingsPanel.panel.querySelector('[data-target-route]');

            chip().click();
            expect(routePin(REFINED, 13)).toBe('mirror');
            chip().click();
            expect(routePin(REFINED, 13)).toBeNull();
        });

        test('buy, craft and mirror pins live in `route`/`craft`; ladder and direct are `mode` alone', async () => {
            const saved = async () => {
                await flushSavingsWrites();
                return game.writes.at(-1).value.targets[`${REFINED}::13`];
            };
            watchTarget(REFINED, 13);

            setRoutePin(REFINED, 13, 'mirror');
            expect(await saved()).toMatchObject({ route: 'mirror' });
            expect((await saved()).craft).toBeUndefined();

            // A craft pin keeps the old Crafting switch, so an older build still reads it
            setRoutePin(REFINED, 13, 'craft');
            expect(await saved()).toMatchObject({ route: 'craft', craft: true });

            setRoutePin(REFINED, 13, 'buy');
            expect((await saved()).craft).toBeUndefined();

            // The ladder never goes through `route`
            setLadder(REFINED, 13, true);
            expect(await saved()).toMatchObject({ mode: 'ladder' });
            expect(['buy', 'craft', 'mirror']).toContain((await saved()).route);
            setRoutePin(REFINED, 13, null);
            expect((await saved()).route).toBeUndefined();
            expect((await saved()).mode).toBe('ladder');
        });

        test('an older build toggling Crafting is obeyed, either way', async () => {
            game.stored = {
                targets: {
                    [`${REFINED}::13`]: { itemHrid: REFINED, enhancementLevel: 13, route: 'mirror', craft: true },
                    '/items/holy_sword': { itemHrid: '/items/holy_sword', enhancementLevel: 0, route: 'craft' },
                },
            };
            await Promise.all((game.gameListeners.character_initialized || []).map((handler) => handler({})));
            await flushSavingsWrites();

            // craft: true beside another route: an older build switched Crafting on
            expect(routePin(REFINED, 13)).toBe('craft');
            // route: craft with craft gone: an older build switched Crafting off
            expect(routePin('/items/holy_sword', 0)).toBe('buy');
        });

        test('a stored route of ladder or enhance folds into mode, and an older build toggling mode round-trips', async () => {
            const load = async (targets) => {
                game.stored = { targets };
                await Promise.all((game.gameListeners.character_initialized || []).map((handler) => handler({})));
                await flushSavingsWrites();
            };
            const sword = { itemHrid: '/items/holy_sword', enhancementLevel: 5 };

            // What the never-released build wrote: the ladder in `route`, and `mode` beside it or not
            await load({ '/items/holy_sword::5': { ...sword, route: 'ladder' } });
            expect(isLaddering('/items/holy_sword', 5)).toBe(true);
            await load({ '/items/holy_sword::5': { ...sword, route: 'enhance' } });
            expect(isLaddering('/items/holy_sword', 5)).toBe(false);

            // The old build toggles the ladder off and on again by `mode` alone; the new build obeys each time
            await load({ '/items/holy_sword::5': { ...sword, route: 'ladder', mode: 'ladder' } });
            expect(isLaddering('/items/holy_sword', 5)).toBe(true);
            await load({ '/items/holy_sword::5': { ...sword } });
            expect(isLaddering('/items/holy_sword', 5)).toBe(false);
            await load({ '/items/holy_sword::5': { ...sword, mode: 'ladder' } });
            expect(isLaddering('/items/holy_sword', 5)).toBe(true);
            // Nothing is left in `route` to disagree with it
            toggleLaddering('/items/holy_sword', 5);
            await flushSavingsWrites();
            expect(game.writes.at(-1).value.targets['/items/holy_sword::5'].route).toBeUndefined();
            expect(game.writes.at(-1).value.targets['/items/holy_sword::5'].mode).toBeUndefined();
        });

        test('Missing Mats follows the chosen route, pinned or Auto', async () => {
            withShards();
            game.prices[`${REFINED}:13`] = { ask: 5_000_000_000, bid: 4_500_000_000 };
            watchTarget(REFINED, 13);
            setRoutePin(REFINED, 13, 'craft');
            equipmentSavingsPanel.show();

            const button = Array.from(equipmentSavingsPanel.panel.querySelectorAll('button')).find((element) =>
                /^(Missing Mats Marketplace|Next: buy )/.test(element.textContent)
            );
            button.click();
            await Promise.resolve();

            // The refine recipe's own bill, at the level it was costed for, and not the mirror's
            expect(craftBills).toHaveLength(1);
            expect(craftBills[0][0]).toBe('/actions/refine_furious');
            expect(bills).toHaveLength(0);
            expect(only().cost).toBe(row(only(), 'craft').cash);
        });

        test('the mirror is priced on the ask, and an estimate is marked as one', () => {
            // Ask and bid apart: the build's inputs and the Buy route are asks, so the mirror is too
            game.prices[`${MIRROR}:0`] = { ask: 612_500_000, bid: 100_000_000 };
            expect(mirrorBuildRoute(REFINED, 13)).toMatchObject({ mirrorPrice: 612_500_000, estimated: false });

            // No ask on the book: only the resolver's estimate is left, and it is flagged
            game.prices[`${MIRROR}:0`] = { ask: 0, bid: 500_000_000 };
            watchTarget(REFINED, 13);
            expect(mirrorBuildRoute(REFINED, 13)).toMatchObject({ mirrorPrice: 500_000_000, estimated: true });
            equipmentSavingsPanel.show();
            expect(text()).toContain('~');
            expect(text()).not.toContain(FAILED);
        });

        test('Auto weighs every route, so a craft is found without the old Crafting switch', () => {
            addRefine();
            game.prices['/items/shard:0'] = { ask: 100_000, bid: 90_000 };
            // The +13 base is on hand and barely bid, so crafting costs 26.6M of shards and a small sale
            game.prices[`${PLAIN}:13`] = { ask: 4_000_000_000, bid: 100_000_000 };
            own(PLAIN, 13);
            watchTarget(REFINED, 13);

            expect(only().route).toBe('craft');
            expect(only().cost).toBe(266 * 100_000);
        });

        test('Auto never climbs the ladder; the old Crafting switch reads as a craft pin', async () => {
            game.stored = {
                targets: { [`${REFINED}::13`]: { itemHrid: REFINED, enhancementLevel: 13, craft: true } },
            };
            await Promise.all((game.gameListeners.character_initialized || []).map((handler) => handler({})));
            await flushSavingsWrites();
            addRefine();
            game.prices['/items/shard:0'] = { ask: 2_380_000, bid: 2_000_000 };

            expect(routePin(REFINED, 13)).toBe('craft');
            expect(only().route).toBe('craft');
        });

        test('real cost is not clamped at zero, so two routes under the trade-in still compare', () => {
            // A worn sword worth 86.4M after tax; the listing is 50M and the mirror build 30M
            const worn = { itemHrid: '/items/holy_sword', enhancementLevel: 0 };
            game.equipment = new Map([['/item_locations/main_hand', worn]]);
            game.prices[`${REFINED}:13`] = { ask: 50_000_000, bid: 40_000_000 };
            game.prices[`${REFINED}:12`] = { ask: 10_000_000, bid: 9_000_000 };
            game.prices[`${PLAIN}:11`] = { ask: 10_000_000, bid: 9_000_000 };
            game.prices[`${MIRROR}:0`] = { ask: 10_000_000, bid: 9_000_000 };
            watchTarget(REFINED, 13);
            const target = only();

            // Both cost nothing in cash, but the mirror nets further below the trade-in
            expect(row(target, 'buy').cash).toBe(0);
            expect(row(target, 'mirror').cash).toBe(0);
            expect(row(target, 'mirror').real).toBeLessThan(row(target, 'buy').real);
            expect(target.route).toBe('mirror');
        });

        test('a one-route card keeps its chip after a carried-over craft pin is cleared', () => {
            // A +1 with no recipe sits below the mirror's first level, so the listing is its only route
            game.prices[`${PLAIN}:1`] = { ask: 50_000_000, bid: 40_000_000 };
            watchTarget(PLAIN, 1);
            // The old Crafting switch, as an earlier build stored it
            setRoutePin(PLAIN, 1, 'craft');
            const offered = only().routes.map((route) => route.id);
            expect(offered).toEqual(['buy']);

            equipmentSavingsPanel.show();
            const chip = () => equipmentSavingsPanel.panel.querySelector('[data-target-route]');
            expect(chip().textContent).toBe('Locked: Craft');
            chip().click();
            expect(routePin(PLAIN, 1)).toBeNull();
            expect(chip().textContent).toBe('Auto: Buy');
            chip().click();
            expect(routePin(PLAIN, 1)).toBe('buy');
            expect(text()).not.toContain(FAILED);
        });

        test('All routes to Auto unpins every card and then hides itself', () => {
            game.prices[`${REFINED}:13`] = { ask: 5_000_000_000, bid: 4_500_000_000 };
            game.prices[`${PLAIN}:13`] = { ask: 4_000_000_000, bid: 3_700_000_000 };
            watchTarget(REFINED, 13);
            watchTarget(PLAIN, 13);
            setRoutePin(REFINED, 13, 'craft');
            setRoutePin(PLAIN, 13, 'buy');

            equipmentSavingsPanel.show();
            const reset = () => equipmentSavingsPanel.panel.querySelector('[data-routes-reset]');
            expect(reset()).toBeTruthy();
            reset().click();
            expect(routePin(REFINED, 13)).toBeNull();
            expect(routePin(PLAIN, 13)).toBeNull();
            expect(reset()).toBeNull();
            expect(text()).not.toContain(FAILED);
        });

        test('the chip names the route in force, and a pin that cannot apply says so', () => {
            watchTarget(REFINED, 13);
            equipmentSavingsPanel.show();
            const chip = () => equipmentSavingsPanel.panel.querySelector('[data-target-route]');
            expect(chip().textContent).toBe('Auto: Mirror');
            expect(text()).not.toContain('Crafting');

            // No refine recipe at all: pinning craft cannot apply, which is not the same as being unpriced
            setRoutePin(REFINED, 13, 'craft');
            const target = only();
            expect(target.route).toBe('mirror');
            expect(target.pinNote).toContain("doesn't apply");
            expect(target.pinNote).not.toContain('no price');
        });

        test('a craft that uses up the worn piece does not also subtract its trade-in from the cash', () => {
            withShards();
            // Wearing the +13 spear the refine would consume
            const worn = { itemHrid: PLAIN, enhancementLevel: 13 };
            game.equipment = new Map([['/item_locations/main_hand', worn]]);
            game.inventory.push({
                itemHrid: PLAIN,
                enhancementLevel: 13,
                count: 1,
                itemLocationHrid: '/item_locations/main_hand',
            });
            game.prices[`${PLAIN}:13`] = { ask: 4_000_000_000, bid: 3_700_000_000 };
            watchTarget(REFINED, 13);

            // 266 shards at 2.38M, in full: the worn piece goes into the craft and cannot be sold too
            expect(row(only(), 'craft').cash).toBe(266 * 2_380_000);
        });

        test('a pinned craft stands on its cash when the consumed copy has no bid', () => {
            withShards();
            // A spare +13 base in the bag, tradable, with nothing bid for it
            own(PLAIN, 13);
            game.prices[`${PLAIN}:13`] = { ask: 4_000_000_000, bid: 0 };
            watchTarget(REFINED, 13);
            setRoutePin(REFINED, 13, 'craft');
            const target = only();

            expect(row(target, 'craft').real).toBeNull();
            expect(target.route).toBe('craft');
            expect(target.cost).toBe(266 * 2_380_000);
            expect(target.pinNote).toBe('');
        });

        test('the worn piece a craft uses up: its unknown sale cancels against the trade-in', () => {
            withShards();
            // Wearing the +5 plain spear that the refine to a ★+5 consumes, and nothing bids at +5
            const worn = { itemHrid: PLAIN, enhancementLevel: 5 };
            game.equipment = new Map([['/item_locations/main_hand', worn]]);
            game.inventory.push({
                itemHrid: PLAIN,
                enhancementLevel: 5,
                count: 1,
                itemLocationHrid: '/item_locations/main_hand',
            });
            game.prices[`${REFINED}:5`] = { ask: 900_000_000, bid: 0 };
            game.prices[`${PLAIN}:5`] = { ask: 0, bid: 0 };
            game.stored = {
                targets: { [`${REFINED}::5`]: { itemHrid: REFINED, enhancementLevel: 5, craft: true } },
            };
            return Promise.all((game.gameListeners.character_initialized || []).map((handler) => handler({}))).then(
                async () => {
                    await flushSavingsWrites();
                    const target = only();

                    expect(routePin(REFINED, 5)).toBe('craft');
                    expect(row(target, 'craft').real).not.toBeNull();
                    expect(target.route).toBe('craft');
                    expect(target.cost).toBe(266 * 2_380_000);
                    expect(target.pinNote).toBe('');
                }
            );
        });

        test('a worn piece the mirror uses up reads as netted while selling, and as given up while keeping', () => {
            const worn = { itemHrid: REFINED, enhancementLevel: 12 };
            game.equipment = new Map([['/item_locations/main_hand', worn]]);
            own(REFINED, 12, '/item_locations/main_hand');
            game.prices[`${REFINED}:13`] = { ask: 9_000_000_000, bid: 8_000_000_000 };
            watchTarget(REFINED, 13);
            equipmentSavingsPanel.show();

            // Selling: every route nets this sale, so no "real cost" is tacked on
            expect(text()).toContain('Uses your worn Furious Spear ★ +12');
            expect(text()).toContain('not sold; no cash sale credit');
            expect(text()).not.toContain('gives up');
            expect(text()).not.toContain('real cost');

            // Keeping the old piece: the sale really is forgone
            setNoSell(true);
            equipmentSavingsPanel.render();
            expect(text()).toContain('gives up');
            expect(text()).toContain('real cost');
            expect(text()).not.toContain('worn Furious Spear');
            expect(text()).not.toContain(FAILED);
        });

        test('screenshot-sized sale toggle credits a different worn copy, never the +12 Mirror input', () => {
            own(REFINED, 12);
            game.prices[`${PLAIN}:11`].ask = 920_000_000;
            const worn = { itemHrid: PLAIN, enhancementLevel: 10 };
            game.equipment = new Map([['/item_locations/main_hand', worn]]);
            own(PLAIN, 10, '/item_locations/main_hand');
            game.prices[`${PLAIN}:10`] = { ask: 300_000_000, bid: 280_000_000 };
            watchTarget(REFINED, 13);
            setRoutePin(REFINED, 13, 'mirror');
            const selling = only();
            expect(selling.cost).toBe(1_263_700_000);
            expect(selling.mirrorBuild.wornConsumed).toBe(false);
            expect(selling.mirrorBuild.inputs.find((input) => input.level === 12)).toMatchObject({
                owned: true,
                worn: false,
            });
            equipmentSavingsPanel.show();
            expect(text()).toContain('Selling other gear');
            expect(text()).toContain('Sells your worn Furious Spear +10');
            expect(text()).toContain('268.8M');
            setNoSell(true);
            equipmentSavingsPanel.render();
            const keeping = only();
            expect(keeping.cost).toBe(1_532_500_000);
            expect(keeping.cost - selling.cost).toBe(afterTax(280_000_000));
            expect(keeping.realCost - selling.realCost).toBe(afterTax(280_000_000));
            expect(text()).not.toContain('Sells your worn');
        });
        test('the consumed worn copy has no cash sale credit and the chip says Used in build', () => {
            game.prices[`${MIRROR}:0`].ask = 610_000_000;
            game.prices[`${PLAIN}:11`].ask = 920_000_000;
            game.prices[`${REFINED}:13`].ask = 3_600_000_000;
            const worn = { itemHrid: REFINED, enhancementLevel: 12 };
            game.equipment = new Map([['/item_locations/main_hand', worn]]);
            own(REFINED, 12, '/item_locations/main_hand');
            watchTarget(REFINED, 13);
            setRoutePin(REFINED, 13, 'mirror');
            const selling = only();
            equipmentSavingsPanel.show();
            expect(selling.wornConsumed).toBe(true);
            expect(selling.cost).toBe(1_530_000_000);
            expect(selling.routes.find((route) => route.id === 'buy').cash).toBe(1_603_200_000);
            expect(equipmentSavingsPanel.panel.querySelector('[data-target-sell]').textContent).toBe('Used in build');
            setNoSell(true);
            expect(only().cost).toBe(selling.cost);
            expect(only().realCost - selling.realCost).toBe(afterTax(2_080_000_000));
        });
        test('a three-copy bag stack can supply one Mirror input while the distinct worn copy is sold once', () => {
            const worn = { itemHrid: REFINED, enhancementLevel: 12 };
            game.equipment = new Map([['/item_locations/main_hand', worn]]);
            own(REFINED, 12, '/item_locations/main_hand');
            game.inventory.push({
                itemHrid: REFINED,
                enhancementLevel: 12,
                count: 3,
                itemLocationHrid: '/item_locations/inventory',
            });
            watchTarget(REFINED, 13);
            setRoutePin(REFINED, 13, 'mirror');
            const selling = only();
            expect(selling.mirrorBuild.wornConsumed).toBe(false);
            expect(selling.mirrorBuild.inputs.find((input) => input.level === 12)).toMatchObject({
                owned: true,
                worn: false,
            });
            expect(selling.cost).toBe(Math.max(0, selling.mirrorBuild.coins - afterTax(2_080_000_000)));
            expect(game.inventory.at(-1).count).toBe(3);
        });

        test('real cost charges the owned base a refine uses up', () => {
            withShards();
            own(PLAIN, 13);
            watchTarget(REFINED, 13);
            const craft = row(only(), 'craft');

            // The +13 base is held, so it adds no cash; its sale is what the refine gives up
            expect(craft.real).toBe(craft.cash + afterTax(3_700_000_000));
        });
    });
});

describe('a craft route that cannot make the target, or cannot be priced', () => {
    // The live card: Grandmaster Magic Charm +12. The recipe takes two Master Magic Charms (nothing lists
    // them) and upgrades a third; it does not retain enhancement, so it makes a +0.
    const GRAND = '/items/grandmaster_magic_charm';
    const MASTER = '/items/master_magic_charm';
    const MIRROR = '/items/philosophers_mirror';

    beforeEach(() => {
        game.equipment = new Map();
        game.details[GRAND] = { name: 'Grandmaster Magic Charm', equipmentDetail: { type: '/equipment_types/charm' } };
        game.details[MASTER] = { name: 'Master Magic Charm', equipmentDetail: { type: '/equipment_types/charm' } };
        game.details[MIRROR] = { name: "Philosopher's Mirror" };
        game.actions['/actions/upgrade_grandmaster_magic_charm'] = {
            outputItems: [{ itemHrid: GRAND, count: 1 }],
            inputItems: [{ itemHrid: MASTER, count: 2 }],
            upgradeItemHrid: MASTER,
        };
        game.prices[`${GRAND}:12`] = { ask: 18_000_000_000, bid: 16_000_000_000 };
        game.prices[`${GRAND}:11`] = { ask: 6_000_000_000, bid: 5_000_000_000 };
        game.prices[`${GRAND}:10`] = { ask: 3_000_000_000, bid: 2_500_000_000 };
        game.prices[`${MIRROR}:0`] = { ask: 1_400_000_000, bid: 1_000_000_000 };
        window.Toolasha = {};
    });

    afterEach(() => {
        delete window.Toolasha;
    });

    test('a recipe that does not retain enhancement is no route to a +12, even pinned', () => {
        // Priced as a +0's materials, it would have quoted a fraction of the 18B listing
        game.prices[`${MASTER}:0`] = { ask: 324_000_000, bid: 300_000_000 };
        watchTarget(GRAND, 12);
        setRoutePin(GRAND, 12, 'craft');
        const [target] = watchedTargets();

        expect(target.routes.map((route) => route.id)).toEqual(['buy', 'mirror']);
        expect(target.route).not.toBe('craft');
        expect(target.pinNote).toContain("doesn't apply");
        expect(target.cost).toBeGreaterThan(648_000_000);
        equipmentSavingsPanel.show();
        expect(text()).not.toContain('Upgrades Master Magic Charm');
        expect(text()).not.toContain(FAILED);
    });

    test('the same recipe is a route to the +0, where it does make the target', () => {
        game.prices[`${MASTER}:0`] = { ask: 324_000_000, bid: 300_000_000 };
        game.prices[`${GRAND}:0`] = { ask: 2_000_000_000, bid: 1_800_000_000 };
        watchTarget(GRAND, 0);

        expect(watchedTargets()[0].routes.map((route) => route.id)).toContain('craft');
    });

    test('a craft with a leg nobody quotes is unpriced, never a partial sum', () => {
        game.prices[`${GRAND}:0`] = { ask: 2_000_000_000, bid: 1_800_000_000 };
        // The planner totals 648M but one leg under it is a purchase with no price
        window.Toolasha = {
            Actions: {
                craftingPlanCalculator: plannerOf((itemHrid) => ({
                    itemHrid,
                    strategy: 'craft',
                    totalCost: 648_000_000,
                    buyPrice: null,
                    children: [
                        { itemHrid: MASTER, strategy: 'buy', buyPrice: null, totalCost: 648_000_000, children: [] },
                    ],
                })),
            },
        };
        watchTarget(GRAND, 0);
        const [target] = watchedTargets();
        const craft = target.routes.find((route) => route.id === 'craft');

        expect(craft).toMatchObject({ cash: null, real: null, priced: false });
        expect(target.route).toBe('buy');
        expect(target.cost).toBe(2_000_000_000);
    });

    test('the planner is handed the pricing mode by name, so it applies the patient tick itself', () => {
        game.prices[`${GRAND}:0`] = { ask: 2_000_000_000, bid: 1_800_000_000 };
        game.profitMode = 'optimistic';
        const modes = [];
        window.Toolasha = {
            Actions: {
                craftingPlanCalculator: plannerOf((itemHrid, quantity, { mode }) => {
                    modes.push(mode);
                    return { itemHrid, strategy: 'buy', totalCost: 1, buyPrice: 1, children: [] };
                }),
            },
        };
        watchTarget(GRAND, 0);
        watchedTargets();

        // A bare 'bid' would be taken as an explicit side, and the planner skips the tick for those
        expect(modes.length).toBeGreaterThan(0);
        expect(new Set(modes)).toEqual(new Set(['optimistic']));
    });
});

describe('the pricing mode setting decides which side of the book each price is read on', () => {
    // 100M ask / 90M bid for the sword bought; 45M ask / 40M bid for the worn cheese sword traded in.
    // The trade-in is a sale, so it reaches the player after the 4% tax, floored.
    const afterTax = (price) => Math.floor(calculatePriceAfterTax(price));
    const cost = () => watchedTargets()[0].cost;

    test('Conservative buys at the ask and sells the old piece into the bid', () => {
        game.profitMode = 'conservative';
        watchTarget('/items/holy_sword');
        expect(cost()).toBe(100_000_000 - afterTax(40_000_000));
        expect(watchedTargets()[0].worn.bid).toBe(afterTax(40_000_000));
    });

    test('Patient Buy buys at the bid and still sells into the bid', () => {
        game.profitMode = 'patientBuy';
        watchTarget('/items/holy_sword');
        expect(cost()).toBe(90_000_000 - afterTax(40_000_000));
    });

    test('Hybrid buys at the ask and sells the old piece at the ask', () => {
        game.profitMode = 'hybrid';
        watchTarget('/items/holy_sword');
        expect(cost()).toBe(100_000_000 - afterTax(45_000_000));
    });

    test('Optimistic buys at the bid and sells the old piece at the ask', () => {
        game.profitMode = 'optimistic';
        watchTarget('/items/holy_sword');
        expect(cost()).toBe(90_000_000 - afterTax(45_000_000));
    });

    test('the patient tick moves a buy at the bid up a step and a sale at the ask down a step', () => {
        game.profitMode = 'optimistic';
        watchTarget('/items/holy_sword');
        const plain = cost();
        game.patientTick = { profitCalc_patientTickBuy: true, profitCalc_patientTickSell: true };
        const ticked = cost();
        delete game.patientTick;

        // A step more to pay for the sword, a step less for the old one: the cost rises, but stays
        // inside the ask and the bid the book offers
        expect(ticked).toBeGreaterThan(plain);
        expect(ticked).toBeLessThan(100_000_000 - afterTax(40_000_000));
    });

    test('a changed mode changes the figure on the very next read, with no stale memo', () => {
        watchTarget('/items/holy_sword');
        game.profitMode = 'conservative';
        const before = cost();
        game.profitMode = 'patientBuy';
        expect(cost()).not.toBe(before);
    });

    test('a buy side with no quote leaves the target unpriced, never free', () => {
        // The ask is the side Conservative reads; there is none, though a bid exists
        game.prices['/items/holy_sword:0'] = { ask: 0, bid: 90_000_000 };
        game.profitMode = 'conservative';
        watchTarget('/items/holy_sword');
        expect(cost()).not.toBe(0);
        expect(watchedTargets()[0].ask).toBe(0);

        // The same book under Patient Buy has a bid to buy at
        game.profitMode = 'patientBuy';
        expect(cost()).toBe(90_000_000 - afterTax(40_000_000));
    });

    test('a worn piece with no quote on the sell side trades in for nothing, not for its other side', () => {
        game.prices['/items/cheese_sword:0'] = { ask: 45_000_000, bid: 0 };
        game.profitMode = 'conservative';
        watchTarget('/items/holy_sword');
        expect(watchedTargets()[0].worn.bid).toBe(0);
        expect(cost()).toBe(100_000_000);

        // Hybrid sells at the ask, which is quoted
        game.profitMode = 'hybrid';
        expect(watchedTargets()[0].worn.bid).toBe(afterTax(45_000_000));
    });

    test('the card labels the buy price by the side it was read on', () => {
        game.profitMode = 'conservative';
        watchTarget('/items/holy_sword');
        equipmentSavingsPanel.show();
        expect(text()).toContain('Ask Price:');

        game.profitMode = 'patientBuy';
        equipmentSavingsPanel.render();
        expect(text()).toContain('Bid Price:');
        expect(text()).not.toContain('Ask Price:');
        expect(text()).not.toContain(FAILED);
    });

    describe("a Philosopher's Mirror build", () => {
        const REFINED = '/items/furious_spear_refined';
        const PLAIN = '/items/furious_spear';
        const MIRROR = '/items/philosophers_mirror';

        beforeEach(() => {
            game.equipment = new Map();
            game.details[PLAIN] = {
                name: 'Furious Spear',
                isTradable: true,
                equipmentDetail: { type: '/equipment_types/main_hand' },
            };
            game.details[REFINED] = {
                name: 'Furious Spear refined',
                equipmentDetail: { type: '/equipment_types/main_hand' },
                baseItemHrids: [PLAIN],
            };
            game.details[MIRROR] = { name: "Philosopher's Mirror" };
            game.prices[`${MIRROR}:0`] = { ask: 612_500_000, bid: 560_000_000 };
            game.prices[`${REFINED}:12`] = { ask: 2_320_000_000, bid: 2_080_000_000 };
            game.prices[`${PLAIN}:11`] = { ask: 940_000_000, bid: 900_000_000 };
        });

        test('bought inputs and the mirror follow the buy side, owned copies the sell side', () => {
            game.inventory.push({
                itemHrid: REFINED,
                enhancementLevel: 12,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            });

            game.profitMode = 'conservative';
            const conservative = mirrorBuildRoute(REFINED, 13);
            expect(conservative.coins).toBe(940_000_000 + 612_500_000);
            expect(conservative.forgone).toBe(afterTax(2_080_000_000));

            game.profitMode = 'optimistic';
            const optimistic = mirrorBuildRoute(REFINED, 13);
            expect(optimistic.coins).toBe(900_000_000 + 560_000_000);
            expect(optimistic.forgone).toBe(afterTax(2_320_000_000));
        });

        test('a bought input with no quote on the buy side leaves the build unpriced, not cheaper', () => {
            game.prices[`${PLAIN}:11`] = { ask: 0, bid: 900_000_000 };
            game.profitMode = 'conservative';
            expect(mirrorBuildRoute(REFINED, 13)).toEqual({ unpriced: true });

            game.profitMode = 'patientBuy';
            expect(mirrorBuildRoute(REFINED, 13)).not.toEqual({ unpriced: true });
        });
    });
});

describe('craft routes distinguish availability from price', () => {
    beforeEach(() => {
        game.equipment = new Map();
        game.actions['/actions/refine'].name = 'Refined Spear';
        game.actions['/actions/refine'].type = '/action_types/cheesesmithing';
        game.actions['/actions/refine'].levelRequirement = { skillHrid: '/skills/cheesesmithing', level: 60 };
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 65 }];
        game.details['/items/artisan_tea'] = {
            consumableDetail: {
                buffs: [
                    { typeHrid: '/buff_types/action_level', flatBoost: 6 },
                    { typeHrid: '/buff_types/artisan', flatBoost: 0.1 },
                ],
            },
        };
        game.details['/items/ultra_cheesesmithing_tea'] = {
            name: 'Ultra Cheesesmithing Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/cheesesmithing_level', flatBoost: 8 }] },
        };
        game.drinks = [{ itemHrid: '/items/artisan_tea' }];
        game.inventory.push({ itemHrid: '/items/artisan_tea', count: 5 });
        game.artisan = 0.1;
        watchTarget('/items/refined_spear');
    });
    afterEach(() => {
        delete window.Toolasha;
    });
    test('Auto excludes a known blocked craft while preserving its hypothetical price', () => {
        const [target] = watchedTargets();
        expect(target.route).toBe('buy');
        expect(target.routes.find((row) => row.id === 'craft')).toMatchObject({
            cash: 327_000_000,
            eligibility: { status: 'blocked' },
        });
        equipmentSavingsPanel.show();
        expect(text()).toContain('needs cheesesmithing 66');
        expect(text()).not.toContain(FAILED);
    });
    test('removing Artisan recalculates the material bill and remains a suggestion', () => {
        const [target] = watchedTargets();
        const craft = target.routes.find((row) => row.id === 'craft');
        expect(craft.alternatives).toContainEqual(
            expect.objectContaining({ label: 'Without Artisan', materialsCost: 330_000_000 })
        );
        expect(target.route).toBe('buy');
    });
    test('offers the exact Ultra tea when an equipment slot allows it', () => {
        game.details['/items/pouch'] = { equipmentDetail: { combatStats: { drinkSlots: 2 } } };
        game.equipment.set('/item_locations/pouch', { itemHrid: '/items/pouch' });
        const craft = watchedTargets()[0].routes.find((row) => row.id === 'craft');
        expect(craft.alternatives).toContainEqual(
            expect.objectContaining({ label: 'Requires Ultra Cheesesmithing Tea', materialsCost: 327_000_000 })
        );
    });
    test('an explicit craft pin retains its price and its warning', () => {
        setRoutePin('/items/refined_spear', 0, 'craft');
        const [target] = watchedTargets();
        expect(target.route).toBe('craft');
        expect(target.routes.find((row) => row.id === 'craft').eligibility.status).toBe('blocked');
    });
    test('unknown levels are labeled separately and do not suppress valuation', () => {
        game.skills = [];
        const [target] = watchedTargets();
        expect(target.route).toBe('craft');
        expect(target.routes.find((row) => row.id === 'craft').eligibility.status).toBe('unknown');
    });
    test('a locked intermediate excludes an otherwise startable root route', () => {
        game.skills[0].level = 100;
        game.actions['/actions/shard'] = {
            name: 'Shard',
            type: '/action_types/crafting',
            levelRequirement: { skillHrid: '/skills/crafting', level: 90 },
        };
        game.skills.push({ skillHrid: '/skills/crafting', level: 1 });
        window.Toolasha = {
            Actions: {
                craftingPlanCalculator: plannerOf((hrid) => ({
                    itemHrid: hrid,
                    strategy: 'craft',
                    actionHrid: '/actions/shard',
                    totalCost: 100,
                    children: [],
                })),
            },
        };
        const [target] = watchedTargets();
        expect(target.route).toBe('buy');
        expect(target.routes.find((row) => row.id === 'craft').eligibility.message).toContain('Shard needs crafting');
    });
});

test('an unbuyable locked intermediate retains its hypothetical cost and blocked reason without winning Auto', () => {
    game.equipment = new Map();
    game.skills = [
        { skillHrid: '/skills/cheesesmithing', level: 100 },
        { skillHrid: '/skills/crafting', level: 1 },
    ];
    Object.assign(game.actions['/actions/refine'], {
        type: '/action_types/cheesesmithing',
        levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 60 },
        upgradeItemHrid: null,
    });
    game.actions['/actions/shard'] = {
        name: 'Shard',
        type: '/action_types/crafting',
        levelRequirement: { skillHrid: '/skills/crafting', level: 90 },
    };
    window.Toolasha = {
        Actions: {
            craftingPlanCalculator: plannerOf((itemHrid, _quantity, options) =>
                options.respectEligibility
                    ? { itemHrid, strategy: 'buy', totalCost: Infinity, buyPrice: null, children: [] }
                    : {
                          itemHrid,
                          strategy: 'craft',
                          actionHrid: '/actions/shard',
                          totalCost: 100,
                          children: [],
                      }
            ),
        },
    };
    try {
        watchTarget('/items/refined_spear');
        let [target] = watchedTargets();
        expect(target.route).toBe('buy');
        expect(target.routes.find((row) => row.id === 'craft')).toMatchObject({
            cash: 100,
            eligibility: { status: 'blocked' },
        });
        delete game.prices['/items/refined_spear:0'];
        [target] = watchedTargets();
        expect(target.cost).toBeNull();
        expect(target.route).toBeNull();
        expect(target.routes.find((row) => row.id === 'craft').eligibility.message).toContain('Shard needs crafting');
    } finally {
        delete window.Toolasha;
    }
});

test('Watch requests executable intermediates and can still choose the valid parent craft', () => {
    game.equipment = new Map();
    game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 100 }];
    Object.assign(game.actions['/actions/refine'], {
        type: '/action_types/cheesesmithing',
        levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 60 },
        upgradeItemHrid: null,
    });
    const calls = [];
    window.Toolasha = {
        Actions: {
            craftingPlanCalculator: plannerOf((itemHrid, _quantity, options) => {
                calls.push(options);
                return { itemHrid, strategy: 'buy', totalCost: 100, buyPrice: 100, children: [] };
            }),
        },
    };
    try {
        watchTarget('/items/refined_spear');
        const [target] = watchedTargets();
        expect(target.route).toBe('craft');
        expect(target.routes.find((row) => row.id === 'craft').eligibility.status).toBe('available');
        expect(calls.some((options) => options.variant === 'current' && options.respectEligibility === true)).toBe(
            true
        );
    } finally {
        delete window.Toolasha;
    }
});

describe('Equipment Watch item requirement warnings', () => {
    test('warns beside the target even when affordable, then clears when the requirement is reached', () => {
        game.skills = [{ skillHrid: '/skills/defense', level: 88 }];
        game.prices['/items/holy_sword:12'] = { ask: 1_000_000, bid: 900_000 };
        game.details['/items/holy_sword'].equipmentDetail.levelRequirements = [
            { skillHrid: '/skills/defense', level: 95 },
        ];
        try {
            watchTarget('/items/holy_sword', 12);
            expect(watchedTargets()[0].affordable).toBe(true);
            equipmentSavingsPanel.show();
            expect(text()).toContain('Needs Defense 95 (you: 88)');
            expect(text()).not.toContain(FAILED);
            game.skills[0].level = 95;
            equipmentSavingsPanel.render();
            expect(text()).not.toContain('Needs Defense');
            expect(text()).not.toContain(FAILED);
        } finally {
            game.skills = null;
        }
    });
});

describe('a refused Watch keeps the form', () => {
    test('a house level whose save was refused stays in the form with what was typed', async () => {
        equipmentSavingsPanel.show();
        await flushSavingsWrites();
        equipmentSavingsPanel.panel.querySelector('[data-add-house]').click();
        const list = equipmentSavingsPanel.panel.querySelector('select[class*="toolasha-select"]');
        const roomSelect = Array.from(equipmentSavingsPanel.panel.querySelectorAll('select')).find((select) =>
            Array.from(select.options).some((option) => option.value === '/house_rooms/mystical_study')
        );
        roomSelect.value = '/house_rooms/mystical_study';
        roomSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(list).not.toBeNull();

        // The record cannot be read back, so the save is refused rather than written over it
        resetAbilityGoals({ loaded: false });
        game.unreadable = true;
        game.writes.length = 0;
        try {
            const save = equipmentSavingsPanel.panel.querySelector('[data-save-house]');
            save.click();
            for (let i = 0; i < 40; i++) await Promise.resolve();

            expect(game.writes).toEqual([]);
            const again = equipmentSavingsPanel.panel.querySelector('[data-save-house]');
            expect(again).not.toBeNull();
            expect(again.textContent).toBe('Switched, retry');
        } finally {
            game.unreadable = false;
        }
    });
});

describe('Equipment Watch picker, collapsed once picked', () => {
    const find = (selector) => equipmentSavingsPanel.panel.querySelector(selector);
    const press = (node, key) =>
        node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    const type = (value) => {
        const search = find('[data-pick-search]');
        search.value = value;
        search.dispatchEvent(new Event('input'));
        return search;
    };

    test('a click closes the list, the picked row reopens it and Escape keeps the pick', () => {
        openPicker().querySelector('[data-item-hrid="/items/holy_sword"]').click();
        expect(find('[data-pick-item]')).toBeNull();
        expect(find('[data-pick-search]')).toBeNull();
        expect(find('[data-pick-change]').textContent).toContain('Holy Sword');
        expect(document.activeElement).toBe(find('[data-pick-level="0"]'));
        find('[data-pick-level="5"]').click();

        find('[data-pick-change]').click();
        expect(document.activeElement).toBe(find('[data-pick-search]'));
        press(find('[data-pick-search]'), 'ArrowDown');
        press(find('[data-pick-item]'), 'ArrowDown');
        expect(find('[data-pick-item]')).not.toBeNull();
        press(find('[data-pick-item]'), 'Escape');
        expect(find('[data-pick-item]')).toBeNull();
        expect(document.activeElement).toBe(find('[data-pick-change]'));
        expect(find('[data-pick-change]').textContent).toContain('Holy Sword');

        find('[data-pick-change]').click();
        press(find('[data-pick-search]'), 'Escape');
        expect(find('[data-pick-item]')).toBeNull();

        find('[data-pick-add]').click();
        expect(watchedTargets()[0]).toMatchObject({ itemHrid: '/items/holy_sword', enhancementLevel: 5 });
    });

    test('a redraw keeps the reopened list, its search, highlight, scroll and focus; another slot starts clean', () => {
        const game = vi.fn();
        document.addEventListener('keydown', game);
        openPicker().querySelector('[data-item-hrid="/items/holy_sword"]').click();
        press(find('[data-pick-level="0"]'), 'w');
        find('[data-pick-change]').click();
        type('sword');
        press(find('[data-pick-search]'), 'ArrowDown');
        press(find('[data-pick-item]'), 'Home');
        find('[data-pick-item]').scrollTop = 40;
        const highlighted = find('[data-pick-item]').getAttribute('aria-activedescendant');

        equipmentSavingsPanel.render();

        expect(find('[data-pick-search]').value).toBe('sword');
        expect(find('[data-pick-item]').getAttribute('aria-activedescendant')).toBe(highlighted);
        expect(find('[data-pick-item]').scrollTop).toBe(40);
        expect(document.activeElement).toBe(find('[data-pick-item]'));
        expect(game).not.toHaveBeenCalled();
        document.removeEventListener('keydown', game);

        find('[data-watch-slot="feet"]').click();
        expect(find('[data-pick-change]')).toBeNull();
        expect(find('[data-pick-search]').value).toBe('');
        expect(find('[data-pick-add]').disabled).toBe(true);
        expect(find('[data-pick-level="3"]').disabled).toBe(true);
    });
});
