/**
 * The one enhancement pricing rule.
 *
 * These cases used to be pinned in `upgrade-advisor.test.js`, against that
 * module's own transcription of the rule. The rule now lives here and so do
 * they, because a rule tested only through one of its four callers is a rule
 * three callers can drift away from without anything going red.
 *
 * The sentinels below were both wrong in the same direction — downwards. A
 * missing market side reads as `null`, so a cross-fill guarded by `bid < 0`
 * never ran and a bid-only book fell through to production cost or the vendor
 * sell price, both far under what the material goes for.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const game = vi.hoisted(() => ({
    items: {},
    prices: {},
    actions: {},
    equipment: new Map(),
    drinks: [],
    // When set, this is what resolveActionContext reports instead of `drinks` —
    // lets a test tell the raw slot read and the resolved (in-stock) context
    // apart, to prove production cost follows the latter. `undefined` (the
    // default) mirrors `drinks`, which is all every other test here needs.
    resolvedDrinks: undefined,
    buffVersion: 0,
    customVersion: 0,
    // Per-side custom prices by hrid: { buy, sell }
    customSides: {},
    // When true the game data has not loaded: getInitClientData() answers null
    noInit: false,
    // The market's own price version (moves at once; the listener fires later, coalesced)
    apiVersion: 0,
    // The Iron Cow valuation in force ('market' for a market character); 'vendor' prices every input at its
    // vendor price, as getItemPrice does for an Iron Cow character
    icMode: 'market',
    // The side the profit pricing mode buys on
    buyMode: 'ask',
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => (game.noInit ? null : { itemDetailMap: game.items, actionDetailMap: game.actions }),
        getEquipment: () => new Map(game.equipment),
        getActionDrinkSlots: () => game.drinks,
        getBuffStateVersion: () => game.buffVersion,
        getItemDetails: (hrid) => game.items[hrid] ?? null,
    },
}));
// This module's own concern is the production-cost formula, not the in-stock
// filtering resolveActionContext itself does (that is action-context.test.js's
// job) — bypass straight to whatever the test set up, defaulting to `drinks`.
vi.mock('./action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({
            equipment: new Map(game.equipment),
            drinks: game.resolvedDrinks !== undefined ? game.resolvedDrinks : game.drinks,
        }),
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});
vi.mock('../api/marketplace.js', () => ({
    default: {
        on: () => {},
        get priceVersion() {
            return game.apiVersion;
        },
    },
}));
// The override store's own counter: a custom price changes what a recipe's inputs cost
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => game.customVersion,
}));
vi.mock('./ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getIronCowValuationMode: () => game.icMode,
}));
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: () => game.buyMode,
    getItemPrices: (hrid, level = 0) => game.prices[`${hrid}:${level}`] || null,
    getItemPrice: (hrid, { mode = 'ask', side = 'sell' } = {}) =>
        game.customSides[hrid]?.[side] ??
        (game.icMode === 'vendor' ? game.items[hrid]?.sellPrice || 0 : game.prices[`${hrid}:0`]?.[mode] || 0),
    // The decompose cape value prices its outputs on the Sell side the settings name
    getItemPriceInfo: (hrid, { context = 'profit' } = {}) => {
        const price = game.prices[`${hrid}:0`]?.[game.contextSide?.[context] ?? game.sellSide ?? 'ask'];
        return { price: price || null, source: 'book', estimated: false };
    },
}));

const {
    getEnhancementMaterialPrice,
    perAttemptMaterialCost,
    getCheapestProtectionPrice,
    getProductionCost,
    getProductionCostDetailed,
    getProductionChainTime,
    getProductionChainActions,
    TRAINEE_SHOP_PRICE,
} = await import('./enhancement-pricing.js');

beforeEach(() => {
    game.items = {
        '/items/enhance_mat': { name: 'Mat', sellPrice: 100 },
        '/items/mirror_of_protection': { name: 'Mirror' },
        '/items/fine_sword': { name: 'Fine Sword' },
    };
    game.prices = {};
    game.customSides = {};
    game.actions = {};
    game.equipment = new Map();
    game.drinks = [];
    game.resolvedDrinks = undefined;
    game.noInit = false;
    game.icMode = 'market';
    game.buyMode = 'ask';
    // Monotonic across tests, never reset: the memo maps are module state and
    // survive between tests, so rewinding the version would revive their entries
    game.buffVersion++;
});

describe('getEnhancementMaterialPrice', () => {
    test('a bid-only book is priced at the bid, not at the vendor price', () => {
        // The game sends null for a side with no listing
        game.prices['/items/enhance_mat:0'] = { ask: null, bid: 90_000 };

        expect(getEnhancementMaterialPrice('/items/enhance_mat', 'ask')).toBe(90_000);
    });

    test('an ask-only book still uses the ask, on both sides', () => {
        game.prices['/items/enhance_mat:0'] = { ask: 90_000, bid: null };

        expect(getEnhancementMaterialPrice('/items/enhance_mat', 'ask')).toBe(90_000);
        expect(getEnhancementMaterialPrice('/items/enhance_mat', 'bid')).toBe(90_000);
    });

    test('a two-sided book uses the side it was asked for', () => {
        game.prices['/items/enhance_mat:0'] = { ask: 90_000, bid: 80_000 };

        expect(getEnhancementMaterialPrice('/items/enhance_mat', 'ask')).toBe(90_000);
        expect(getEnhancementMaterialPrice('/items/enhance_mat', 'bid')).toBe(80_000);
    });

    test('a book with neither side and no recipe is unpriced, not the vendor price', () => {
        game.prices['/items/enhance_mat:0'] = { ask: null, bid: null };

        // No recipe produces it here and the vendor's 100 is deliberately not a fallback
        expect(game.items['/items/enhance_mat'].sellPrice).toBe(100);
        expect(getEnhancementMaterialPrice('/items/enhance_mat', 'ask')).toBe(0);
    });

    test('a recipe that is itself unpriceable leaves the material unpriced', () => {
        game.items['/items/ghost_mat'] = { name: 'Ghost Mat', sellPrice: 100 };
        game.items['/items/ghost_ore'] = { name: 'Ghost Ore', sellPrice: 50 };
        game.actions['/actions/make_ghost'] = {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/ghost_ore', count: 2 }],
            outputItems: [{ itemHrid: '/items/ghost_mat', count: 1 }],
        };

        expect(getEnhancementMaterialPrice('/items/ghost_mat', 'ask')).toBe(0);
    });

    test('production cost beats the vendor price when there is a recipe', () => {
        // A material of its own, because the production-cost memo is keyed on
        // the price-feed version rather than reset per test: another case's
        // "no recipe, so 0" would still be cached for a shared hrid
        game.items['/items/craft_mat'] = { name: 'Craft Mat', sellPrice: 100 };
        game.prices['/items/ore:0'] = { ask: 250, bid: 240 };
        game.items['/items/ore'] = { name: 'Ore' };
        game.actions['/actions/make_mat'] = {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/ore', count: 2 }],
            outputItems: [{ itemHrid: '/items/craft_mat', count: 1 }],
        };

        expect(getEnhancementMaterialPrice('/items/craft_mat', 'ask')).toBe(500);
    });

    test('coins are worth their face value and trainee charms the shop price', () => {
        expect(getEnhancementMaterialPrice('/items/coin')).toBe(1);
        expect(getEnhancementMaterialPrice('/items/trainee_task_charm')).toBe(TRAINEE_SHOP_PRICE);
        expect(TRAINEE_SHOP_PRICE).toBe(250_000);
    });

    test('nothing known at all is 0', () => {
        expect(getEnhancementMaterialPrice('/items/unknown')).toBe(0);
        expect(getEnhancementMaterialPrice(null)).toBe(0);
    });
});

describe('perAttemptMaterialCost', () => {
    test('sums the recipe at the ask side', () => {
        game.prices['/items/enhance_mat:0'] = { ask: 90_000, bid: 80_000 };

        expect(perAttemptMaterialCost({ enhancementCosts: [{ itemHrid: '/items/enhance_mat', count: 3 }] })).toEqual({
            cost: 270_000,
            hasCost: true,
            hasMissingPrices: false,
        });
    });

    test('an unpriced material is flagged, not silently dropped', () => {
        game.prices['/items/enhance_mat:0'] = { ask: 90_000, bid: 80_000 };

        const result = perAttemptMaterialCost({
            enhancementCosts: [
                { itemHrid: '/items/enhance_mat', count: 1 },
                { itemHrid: '/items/unknown', count: 1 },
            ],
        });

        // The priced part is kept — a partial bill is more use than none — but
        // the caller is told it is partial rather than being handed an under-quote
        expect(result).toEqual({ cost: 90_000, hasCost: true, hasMissingPrices: true });
    });

    test('a material the recipe consumes none of is neither priced nor flagged unpriced', () => {
        game.prices['/items/enhance_mat:0'] = { ask: 90_000, bid: 80_000 };

        const result = perAttemptMaterialCost({
            enhancementCosts: [
                { itemHrid: '/items/enhance_mat', count: 2 },
                { itemHrid: '/items/unknown', count: 0 },
            ],
        });

        expect(result).toEqual({ cost: 180_000, hasCost: true, hasMissingPrices: false });
    });

    test('an item with no recipe costs nothing per attempt and knows it', () => {
        expect(perAttemptMaterialCost({})).toEqual({ cost: 0, hasCost: false, hasMissingPrices: false });
    });

    test('a caller with its own price feed can supply it', () => {
        const result = perAttemptMaterialCost(
            { enhancementCosts: [{ itemHrid: '/items/enhance_mat', count: 2 }] },
            { priceMaterial: () => 5 }
        );

        expect(result.cost).toBe(10);
    });
});

describe('production-cost memo invalidation', () => {
    /** One recipe per test hrid: 2 ore at 250 ask = 500 with no buffs */
    function makeRecipe(matHrid, oreHrid) {
        game.items[matHrid] = { name: 'Memo Mat' };
        game.items[oreHrid] = { name: 'Memo Ore' };
        game.prices[`${oreHrid}:0`] = { ask: 250, bid: 240 };
        game.actions[`/actions/make_${matHrid.split('/').pop()}`] = {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: oreHrid, count: 2 }],
            outputItems: [{ itemHrid: matHrid, count: 1 }],
        };
    }

    const ARTISAN_TEA = {
        name: 'Artisan Tea',
        consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
    };

    test('the same query twice is served from the memo', () => {
        makeRecipe('/items/memo_mat', '/items/memo_ore');
        expect(getProductionCost('/items/memo_mat')).toBe(500);

        // Change the inputs behind the memo's back; neither the price feed nor
        // the buff state moved, so the stale figure is exactly what a memo serves
        game.prices['/items/memo_ore:0'] = { ask: 1_000, bid: 990 };
        expect(getProductionCost('/items/memo_mat')).toBe(500);
    });

    test('a custom price edit recomputes the fallback even when the feed did not move', () => {
        makeRecipe('/items/custom_mat', '/items/custom_ore');
        expect(getProductionCost('/items/custom_mat')).toBe(500);

        // The recipe's input is repriced behind the memo's back (a custom price reads through the
        // same price lookup); only the override store's version says so
        game.prices['/items/custom_ore:0'] = { ask: 1_000, bid: 990 };
        expect(getProductionCost('/items/custom_mat')).toBe(500);
        game.customVersion++;
        expect(getProductionCost('/items/custom_mat')).toBe(2_000);
    });

    test('a game value-map swap recomputes the cost even when no price listener fired', async () => {
        const { applyMarketValuesMessage, _resetMarketValues } = await import('./market-values.js');
        _resetMarketValues();
        makeRecipe('/items/vmap_mat', '/items/vmap_ore');
        expect(getProductionCost('/items/vmap_mat')).toBe(500);
        // The map clamps what the price lookup answers; here the lookup just changes behind the memo
        game.prices['/items/vmap_ore:0'] = { ask: 1_000, bid: 990 };
        expect(getProductionCost('/items/vmap_mat')).toBe(500);
        applyMarketValuesMessage({ marketValuesVersion: 9, marketItemValues: { '/items/vmap_ore': { 0: 1_000 } } });
        expect(getProductionCost('/items/vmap_mat')).toBe(2_000);
        _resetMarketValues();
    });

    test('a price that moved but has not been announced yet is not served from the memo', () => {
        makeRecipe('/items/window_mat', '/items/window_ore');
        expect(getProductionCost('/items/window_mat')).toBe(500);
        // getPrice() answers the new figure the moment the market's version moves; the listeners
        // are told 100 ms later, so a recompute here must not be stored as if it were current
        game.prices['/items/window_ore:0'] = { ask: 1_000, bid: 990 };
        game.apiVersion++;
        expect(getProductionCost('/items/window_mat')).toBe(2_000);
        expect(getProductionChainTime('/items/window_mat')).toBe(0);
        // and the next move is seen too
        game.prices['/items/window_ore:0'] = { ask: 300, bid: 290 };
        game.apiVersion++;
        expect(getProductionCost('/items/window_mat')).toBe(600);
    });

    test('inputs are priced at the custom buy figure, not the custom sell one', () => {
        makeRecipe('/items/side_mat', '/items/side_ore');
        game.customSides['/items/side_ore'] = { buy: 300, sell: 900 };
        // 2 ore at the buy price of 300
        expect(getProductionCost('/items/side_mat')).toBe(600);
    });

    test('a bill that counted an unpriced input as nothing is partial, and says so up the chain', () => {
        makeRecipe('/items/part_mat', '/items/part_ore');
        game.actions['/actions/make_part_mat'].inputItems.push({ itemHrid: '/items/no_such_dust', count: 1 });
        // An item crafted from that partial bill is itself partial
        game.items['/items/part_top'] = { name: 'Top' };
        game.actions['/actions/make_part_top'] = {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/part_mat', count: 1 }],
            outputItems: [{ itemHrid: '/items/part_top', count: 1 }],
        };
        expect(getProductionCostDetailed('/items/part_mat')).toEqual({ cost: 500, partial: true });
        // The number is the same either way
        expect(getProductionCost('/items/part_mat')).toBe(500);
        expect(getProductionCostDetailed('/items/part_top')).toEqual({ cost: 500, partial: true });
    });

    test('a fully priced bill is not partial', () => {
        makeRecipe('/items/whole_mat', '/items/whole_ore');
        expect(getProductionCostDetailed('/items/whole_mat').partial).toBe(false);
    });

    test('a drink change recomputes the fallback', () => {
        makeRecipe('/items/drink_mat', '/items/drink_ore');
        game.items['/items/artisan_tea'] = ARTISAN_TEA;
        expect(getProductionCost('/items/drink_mat')).toBe(500);

        // Drinking artisan tea bumps the buff version, so the memo misses and
        // the 10% material reduction reaches the figure
        game.drinks = [{ itemHrid: '/items/artisan_tea' }];
        game.buffVersion++;
        expect(getProductionCost('/items/drink_mat')).toBe(450);
    });

    test('a slotted tea resolveActionContext drops (out of stock, no longer buffed) gives no discount', () => {
        // The raw slot read (`game.drinks`) still names the tea — production
        // cost used to read that directly and keep crediting the discount
        // forever. `resolveActionContext` is what actually decides whether a
        // slotted tea still applies, so this pins that its answer — not the
        // raw slot — is what the cost follows.
        makeRecipe('/items/stale_mat', '/items/stale_ore');
        game.items['/items/artisan_tea'] = ARTISAN_TEA;
        game.drinks = [{ itemHrid: '/items/artisan_tea' }];
        game.resolvedDrinks = [];
        game.buffVersion++;

        expect(getProductionCost('/items/stale_mat')).toBe(500);
    });

    test('a gear change recomputes the fallback', () => {
        makeRecipe('/items/gear_mat', '/items/gear_ore');
        game.items['/items/artisan_tea'] = ARTISAN_TEA;
        game.items['/items/conc_pouch'] = {
            name: 'Concentration Pouch',
            equipmentDetail: { noncombatStats: { drinkConcentration: 0.5 } },
        };
        game.drinks = [{ itemHrid: '/items/artisan_tea' }];
        expect(getProductionCost('/items/gear_mat')).toBe(450);

        // Equipping drink concentration scales the tea to 15%: 2 × 250 × 0.85
        game.equipment.set('/item_locations/pouch', { itemHrid: '/items/conc_pouch', enhancementLevel: 0 });
        game.buffVersion++;
        expect(getProductionCost('/items/gear_mat')).toBe(425);
    });
});

describe('getCheapestProtectionPrice', () => {
    beforeEach(() => {
        game.prices['/items/mirror_of_protection:0'] = { ask: 2_000_000, bid: 1_900_000 };
        game.prices['/items/fine_sword:0'] = { ask: 500_000, bid: 480_000 };
    });

    test('a second copy of the piece counts, and can be the cheapest', () => {
        expect(getCheapestProtectionPrice('/items/fine_sword')).toEqual({
            price: 500_000,
            itemHrid: '/items/fine_sword',
        });
    });

    test('includeSelf false leaves only the things you can actually buy', () => {
        // What the savings card needs: its targets are untradable gear, where
        // there is no second copy on the market at any price
        expect(getCheapestProtectionPrice('/items/fine_sword', { includeSelf: false })).toEqual({
            price: 2_000_000,
            itemHrid: '/items/mirror_of_protection',
        });
    });

    test('nothing priceable is null, not zero', () => {
        game.prices = {};

        // Zero read as a price makes protection free, and a free protection wins
        // every strategy comparison on a quote nobody has a basis for
        expect(getCheapestProtectionPrice('/items/fine_sword')).toEqual({ price: null, itemHrid: null });
    });
});

describe('getProductionCostDetailed before game data loads', () => {
    test('a null init is unpriced and flagged partial, not a throw, and is not cached', () => {
        game.items['/items/late_mat'] = { name: 'Late' };
        game.noInit = true;

        expect(getProductionCostDetailed('/items/late_mat')).toEqual({ cost: 0, partial: true });
        expect(getProductionCost('/items/late_mat')).toBe(0);

        // Once the data arrives the earlier answer must not stick
        game.noInit = false;
        game.prices['/items/enhance_mat:0'] = { ask: 100, bid: 100 };
        game.actions['/actions/make_late'] = {
            type: '/action_types/cheesesmithing',
            inputItems: [{ itemHrid: '/items/enhance_mat', count: 2 }],
            outputItems: [{ itemHrid: '/items/late_mat', count: 1 }],
        };
        expect(getProductionCostDetailed('/items/late_mat').cost).toBe(200);
    });
});

describe('getProductionCostDetailed and the Iron Cow valuation', () => {
    test('switching the valuation reprices a cost already remembered', () => {
        game.items['/items/ic_out'] = { name: 'Out' };
        game.prices['/items/enhance_mat:0'] = { ask: 1_000, bid: 900 };
        game.actions['/actions/make_ic_out'] = {
            type: '/action_types/cheesesmithing',
            inputItems: [{ itemHrid: '/items/enhance_mat', count: 3 }],
            outputItems: [{ itemHrid: '/items/ic_out', count: 1 }],
        };
        // Market valuation: the book's ask
        expect(getProductionCostDetailed('/items/ic_out').cost).toBe(3_000);

        // Vendor valuation moves no price feed, buff or custom version, yet every input is now 100
        game.icMode = 'vendor';
        expect(getProductionCostDetailed('/items/ic_out').cost).toBe(300);

        // And back: the market figure, not the vendor one remembered a moment ago
        game.icMode = 'market';
        expect(getProductionCostDetailed('/items/ic_out').cost).toBe(3_000);
    });
});

describe('a refined untradable cape is its refinement stones alone', () => {
    const CAPE = '/items/test_cape';
    const REFINED = '/items/test_cape_refined';
    const STONE = '/items/test_stone';

    beforeEach(() => {
        game.items[CAPE] = { name: 'Cape', equipmentDetail: { type: '/equipment_types/back' } };
        game.items[REFINED] = { name: 'Cape R', equipmentDetail: { type: '/equipment_types/back' } };
        game.items[STONE] = { name: 'Stone' };
        // The real shape: a refinement is a production skill's recipe, the base cape its upgradeItemHrid
        game.actions['/actions/tailoring/test_cape_refined'] = {
            type: '/action_types/tailoring',
            retainAllEnhancement: true,
            inputItems: [
                { itemHrid: STONE, count: 10 },
                { itemHrid: '/items/coin', count: 500 },
            ],
            outputItems: [{ itemHrid: REFINED, count: 1 }],
            upgradeItemHrid: CAPE,
        };
        game.prices[`${STONE}:0`] = { ask: 100, bid: 90 };
        game.prices['/items/mirror_of_protection:0'] = { ask: 7000, bid: 6000 };
    });

    test('stones plus the base by the setting: zero is complete, mirror adds one mirror price', async () => {
        const { default: config } = await import('../core/config.js');
        const costs = {};
        for (const mode of ['zero', 'mirror']) {
            const spy = vi
                .spyOn(config, 'getSettingValue')
                .mockImplementation((key, fallback) => (key === 'untradableCapeBaseValue' ? mode : fallback));
            game.buffVersion++;
            costs[mode] = getProductionCostDetailed(REFINED, 'ask');
            if (mode === 'mirror') expect(getProductionCostDetailed(REFINED, 'bid').cost).toBe(1400 + 6000);
            spy.mockRestore();
        }
        expect(costs.zero).toEqual({ cost: 1500, partial: false });
        expect(costs.mirror).toEqual({ cost: 1500 + 7000, partial: false });
    });

    test('a mirror setting with no mirror price is a flagged floor, zero is not', async () => {
        const { default: config } = await import('../core/config.js');
        delete game.prices['/items/mirror_of_protection:0'];
        const results = {};
        for (const mode of ['zero', 'mirror']) {
            const spy = vi
                .spyOn(config, 'getSettingValue')
                .mockImplementation((key, fallback) => (key === 'untradableCapeBaseValue' ? mode : fallback));
            game.buffVersion++;
            results[mode] = getProductionCostDetailed(REFINED, 'ask');
            spy.mockRestore();
        }
        expect(results.zero).toEqual({ cost: 1500, partial: false });
        expect(results.mirror).toEqual({ cost: 1500, partial: true });
    });

    test('on decompose, changing the Sell setting re-costs the cape instead of serving the cached bill', async () => {
        const { default: config } = await import('../core/config.js');
        const ESSENCE = '/items/test_essence';
        game.items[CAPE].alchemyDetail = { decomposeItems: [{ itemHrid: ESSENCE, count: 2000 }] };
        game.prices[`${ESSENCE}:0`] = { ask: 500, bid: 400 };
        const costWith = (profitMode, sellSide) => {
            game.sellSide = sellSide;
            const spy = vi.spyOn(config, 'getSettingValue').mockImplementation((key, fallback) => {
                if (key === 'untradableCapeBaseValue') return 'decompose';
                if (key === 'profitCalc_pricingMode') return profitMode;
                return fallback;
            });
            const result = getProductionCostDetailed(REFINED, 'ask');
            spy.mockRestore();
            return result;
        };
        // hybrid sells at the ask, conservative at the bid: no feed, buff or custom version moves in between
        const hybrid = costWith('hybrid', 'ask');
        const conservative = costWith('conservative', 'bid');
        expect(hybrid.cost).toBeCloseTo(1500 + 2000 * 500 * 0.96, 6);
        expect(conservative.cost).toBeCloseTo(1500 + 2000 * 400 * 0.96, 6);
        game.sellSide = undefined;
    });

    test('on decompose, a net-worth bill reads the net-worth Sell side, never the profit one, and the two do not share a cache entry', async () => {
        const { default: config } = await import('../core/config.js');
        const ESSENCE = '/items/test_essence';
        game.items[CAPE].alchemyDetail = { decomposeItems: [{ itemHrid: ESSENCE, count: 2000 }] };
        game.prices[`${ESSENCE}:0`] = { ask: 500, bid: 400 };
        game.contextSide = { profit: 'bid', networth: 'ask' };
        const spy = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'untradableCapeBaseValue' ? 'decompose' : fallback));
        const profit = getProductionCostDetailed(REFINED, 'ask');
        const networth = getProductionCostDetailed(REFINED, 'ask', 'networth');
        spy.mockRestore();
        game.contextSide = undefined;
        expect(profit.cost).toBeCloseTo(1500 + 2000 * 400 * 0.96, 6);
        expect(networth.cost).toBeCloseTo(1500 + 2000 * 500 * 0.96, 6);
    });

    test('an unpriced stone leaves the bill partial under either setting', async () => {
        const { default: config } = await import('../core/config.js');
        delete game.prices[`${STONE}:0`];
        for (const mode of ['zero', 'mirror']) {
            const spy = vi
                .spyOn(config, 'getSettingValue')
                .mockImplementation((key, fallback) => (key === 'untradableCapeBaseValue' ? mode : fallback));
            game.buffVersion++;
            expect(getProductionCostDetailed(REFINED, 'ask').partial).toBe(true);
            spy.mockRestore();
        }
    });
});

describe('getProductionChainActions', () => {
    function chain() {
        game.items['/items/chain_x'] = { name: 'X' };
        game.items['/items/chain_y'] = { name: 'Y' };
        game.items['/items/chain_ore'] = { name: 'Ore' };
        game.prices['/items/chain_ore:0'] = { ask: 250, bid: 240 };
        game.actions['/actions/make_chain_x'] = {
            type: '/action_types/crafting',
            baseTimeCost: 10e9,
            upgradeItemHrid: '/items/chain_y',
            inputItems: [],
            outputItems: [{ itemHrid: '/items/chain_x', count: 1 }],
        };
        game.actions['/actions/make_chain_y'] = {
            type: '/action_types/crafting',
            baseTimeCost: 5e9,
            inputItems: [{ itemHrid: '/items/chain_ore', count: 2 }],
            outputItems: [{ itemHrid: '/items/chain_y', count: 1 }],
        };
        game.buffVersion++;
        game.apiVersion++;
    }

    test('lists the same actions the chain time adds up, down through a crafted upgrade item', () => {
        chain();
        expect(getProductionChainActions('/items/chain_x')).toEqual(['/actions/make_chain_x', '/actions/make_chain_y']);
        expect(getProductionChainTime('/items/chain_x')).toBe(15);
    });

    test('an upgrade item that is cheaper to buy ends the chain, as it does for the time', () => {
        chain();
        game.prices['/items/chain_y:0'] = { ask: 100, bid: 90 };
        game.apiVersion++;
        expect(getProductionChainActions('/items/chain_x')).toEqual(['/actions/make_chain_x']);
        expect(getProductionChainTime('/items/chain_x')).toBe(10);
    });

    test('the chain takes the route the cost takes on the profit Buy side', () => {
        chain();
        // Crafting Y costs 500 at ask and 480 at bid; buying it costs 1,200 at ask and 300 at bid
        game.prices['/items/chain_y:0'] = { ask: 1200, bid: 300 };
        game.apiVersion++;

        expect(getProductionCostDetailed('/items/chain_x', 'ask').cost).toBe(500); // Y crafted
        expect(getProductionChainTime('/items/chain_x')).toBe(15);

        // The mode is switched with no price update: the remembered ask answer must not be served
        game.buyMode = 'bid';
        expect(getProductionCostDetailed('/items/chain_x', 'bid').cost).toBe(300); // Y bought
        expect(getProductionChainTime('/items/chain_x')).toBe(10);
        expect(getProductionChainActions('/items/chain_x')).toEqual(['/actions/make_chain_x']);

        // The reverse: cheaper to buy at ask, cheaper to craft at bid
        game.prices['/items/chain_y:0'] = { ask: 495, bid: 490 };
        game.apiVersion++;
        expect(getProductionCostDetailed('/items/chain_x', 'bid').cost).toBe(480); // Y crafted
        expect(getProductionChainTime('/items/chain_x')).toBe(15);
        expect(getProductionChainActions('/items/chain_x')).toEqual(['/actions/make_chain_x', '/actions/make_chain_y']);
    });

    test('an item nothing produces has no chain', () => {
        expect(getProductionChainActions('/items/nothing_makes_this')).toEqual([]);
    });
});
