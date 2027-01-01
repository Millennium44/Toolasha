/**
 * Tests for dungeon key costing
 *
 * The market book and the recipe book are mocked; the costing is not — the real
 * `describeDirectCraft` runs underneath, because the thing worth pinning is
 * that the two sources of a key are compared correctly, not that a stub
 * returned what it was told to.
 *
 * Standing fixture (unless a test says otherwise):
 *   chimerical essence   — no recipe, ask 1000 / bid 900
 *   chimerical chest key — 5 essence → 1, ask 8000 / bid 4000
 *                          craft is 5000 at ask, 4500 at bid
 *   chimerical entry key — no recipe, ask 20000
 *   pirate chest key     — 5 essence → 1, not on the market
 *   sinister chest key   — no recipe, not on the market
 *
 * A second fixture, used only by the "direct recipe" describe block below,
 * covers the case the standing fixture cannot: a material that is itself
 * cheaper to craft than to buy.
 *   test log    — no recipe, ask 50
 *   test lumber — 2 logs → 1, ask 500 (craft would be 100 — cheaper, and
 *                 exactly the trap a recursive planner would fall into)
 *   test direct key — 100 coin + 2 lumber → 1, not on the market
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { patientTickPrice } from './patient-tick.js';

const settings = vi.hoisted(() => ({
    keyPricingMode: 'ask',
    pricingMode: 'hybrid',
    patientTickBuy: false,
    patientTickSell: false,
}));

const game = vi.hoisted(() => ({ initClientData: null, itemDetails: {} }));

const customPrices = vi.hoisted(() => ({ buy: {} }));
const market = vi.hoisted(() => ({
    /** itemHrid → {ask, bid}, or absent for "nobody is selling" */
    book: {},
    /** itemHrids whose price is read from the game's value map, not the book */
    estimated: new Set(),
}));

const buffs = vi.hoisted(() => ({ actionStats: { actionTime: 60, totalEfficiency: 0 } }));

/** Who is logged in, and the artisan bonus that makes their craft cost theirs */
const player = vi.hoisted(() => ({ id: 'char-1', artisan: 0 }));

/** The Iron Cow valuation in force: 'market' for a market character, 'vendor' values items at their vendor price */
const ironCow = vi.hoisted(() => ({ mode: 'market', real: false, modeOn: false }));

vi.mock('./ironcow-valuation.js', async (importOriginal) => {
    const vendorOf = (hrid) => (ironCow.mode === 'vendor' ? game.itemDetails[hrid]?.sellPrice || null : null);
    return {
        ...(await importOriginal()),
        getIronCowValuationMode: () => ironCow.mode,
        cannotBuy: () => ironCow.real || ironCow.modeOn,
        ironCowBook: (hrid) => {
            const price = vendorOf(hrid);
            return price ? { ask: price, bid: price, source: 'vendor' } : null;
        },
    };
});

vi.mock('../core/config.js', () => ({
    default: {
        getSettingValue: (id) => {
            if (id === 'profitCalc_pricingMode') return settings.pricingMode;
            if (id === 'profitCalc_patientTickBuy') return settings.patientTickBuy;
            if (id === 'profitCalc_patientTickSell') return settings.patientTickSell;
            return settings.keyPricingMode;
        },
    },
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getSkills: () => [],
        getCurrentCharacterId: () => player.id,
    },
}));

vi.mock('../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => market.book[hrid] ?? null },
}));

vi.mock('./market-data.js', () => {
    const infoOf = (hrid, options = {}) => {
        // The real resolver's first step: a player's custom price for this side
        const custom = options.side === 'buy' ? customPrices.buy[hrid] : undefined;
        if (custom != null) return { price: custom, source: 'custom', estimated: false };
        // Its second: an Iron Cow character's vendor valuation replaces the book
        const vendor = ironCow.mode === 'vendor' ? game.itemDetails[hrid]?.sellPrice : null;
        if (vendor) return { price: vendor, source: 'vendor', estimated: false };
        const entry = market.book[hrid];
        if (!entry) return { price: null, source: null, estimated: false };

        const resolvedMode =
            options.mode || (settings.pricingMode === 'patientBuy' && options.side === 'buy' ? 'bid' : 'ask');
        const basis = entry[resolvedMode] != null ? resolvedMode : 'ask';
        const price = entry[basis];
        if (price == null) return { price: null, source: null, estimated: false };
        const estimated = market.estimated.has(hrid);
        if (options.mode || options.context !== 'profit') return { price, source: 'book', estimated };

        return {
            price: patientTickPrice(price, options.side || 'sell', basis, {
                ask: entry.ask,
                bid: entry.bid,
                itemHrid: hrid,
            }),
            source: 'book',
            estimated,
        };
    };
    return {
        onProfitPriceInputsChange: () => {},
        // The real rule, kept to the two modes these tests use: hybrid buys at the
        // ask, patientBuy at the bid.
        getPricingMode: (context, side) =>
            context === 'profit' && side === 'buy' && settings.pricingMode === 'patientBuy' ? 'bid' : 'ask',
        // Prices a key's recipe materials (a key's own market price goes through
        // `marketAPI.getPrice` directly — see `buyPriceFor`)
        getItemPriceInfo: infoOf,
        getItemPrice: (hrid, options = {}) => infoOf(hrid, options).price,
    };
});

vi.mock('./game-lookups.js', () => ({ getShopCoinOnlyCost: () => 0, getShopCoinCost: () => 0 }));

vi.mock('./tea-parser.js', () => ({ parseArtisanBonus: () => player.artisan, getDrinkConcentration: () => 0 }));

// parseArtisanBonus above ignores its arguments, so what resolveActionContext
// returns is not what this suite is pinning — only that calling it does not
// throw (the real one reaches a loadout-snapshot feature module this suite
// never mocks).
vi.mock('./action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});

vi.mock('./action-calculator.js', () => ({ calculateActionStats: () => buffs.actionStats }));

const {
    describeKeyCost,
    describeKeyCosts,
    formatKeyCostNote,
    getKeyPricingMode,
    getKeyUnitCost,
    getKeyCostInfo,
    invalidateKeyCostCache,
    resolveKeyPricing,
} = await import('./key-cost.js');
const { nextPriceUp } = await import('./market-values.js');

const ESSENCE = '/items/chimerical_essence';
const CHEST_KEY = '/items/chimerical_chest_key';
const ENTRY_KEY = '/items/chimerical_entry_key';
const PIRATE_KEY = '/items/pirate_chest_key';
const SINISTER_KEY = '/items/sinister_chest_key';

/** A recipe of `count` essence into one of `itemHrid` */
function essenceRecipe(itemHrid, count = 5) {
    return {
        type: '/action_types/crafting',
        category: '/action_categories/crafting/key',
        inputItems: [{ itemHrid: ESSENCE, count }],
        outputItems: [{ itemHrid, count: 1 }],
        levelRequirement: { skillHrid: '/skills/crafting', level: 60 },
    };
}

beforeEach(() => {
    settings.keyPricingMode = 'ask';
    settings.pricingMode = 'hybrid';
    settings.patientTickBuy = false;
    settings.patientTickSell = false;
    market.estimated = new Set();
    player.id = 'char-1';
    player.artisan = 0;
    ironCow.mode = 'market';
    ironCow.real = false;
    ironCow.modeOn = false;
    invalidateKeyCostCache();
    buffs.actionStats = { actionTime: 60, totalEfficiency: 0 };

    game.itemDetails = {
        [ESSENCE]: { name: 'Chimerical Essence', isTradable: true },
        [CHEST_KEY]: { name: 'Chimerical Chest Key', isTradable: true },
        [ENTRY_KEY]: { name: 'Chimerical Entry Key', isTradable: true },
        [PIRATE_KEY]: { name: 'Pirate Chest Key', isTradable: true },
        [SINISTER_KEY]: { name: 'Sinister Chest Key', isTradable: true },
    };

    // A fresh object each time: the production index is cached against the
    // identity of `actionDetailMap`, so reusing one would leak recipes between
    // tests that deliberately have none.
    game.initClientData = {
        itemDetailMap: game.itemDetails,
        actionDetailMap: {
            '/actions/crafting/chimerical_chest_key': essenceRecipe(CHEST_KEY),
            '/actions/crafting/pirate_chest_key': essenceRecipe(PIRATE_KEY),
        },
    };

    market.book = {
        [ESSENCE]: { ask: 1000, bid: 900 },
        [CHEST_KEY]: { ask: 8000, bid: 4000 },
        [ENTRY_KEY]: { ask: 20000, bid: 15000 },
    };
});

describe('the Iron Cow valuation', () => {
    test('switching it misses the craft-basis cache instead of serving the old figure', () => {
        settings.keyPricingMode = 'craft';
        game.itemDetails[ESSENCE].sellPrice = 40;

        // Not on the market, so the craft basis costs 5 essence at the ask
        expect(getKeyCostInfo(PIRATE_KEY).unitCost).toBe(5000);

        // Vendor valuation: the essence is worth its vendor price, within the cache's minute
        ironCow.mode = 'vendor';
        expect(getKeyCostInfo(PIRATE_KEY).unitCost).toBe(200);

        ironCow.mode = 'market';
        expect(getKeyCostInfo(PIRATE_KEY).unitCost).toBe(5000);
    });
});

describe('patient +1 tick', () => {
    test('synced to a patient global buy side, the bid steps one tick up', () => {
        settings.keyPricingMode = 'synced';
        settings.pricingMode = 'patientBuy';
        settings.patientTickBuy = true;

        expect(describeKeyCost(ENTRY_KEY).buyPrice).toBe(nextPriceUp(15000));
        expect(getKeyUnitCost(ENTRY_KEY)).toBe(nextPriceUp(15000));
        // A caller echoing the resolved side back (as combat stats does) still follows it
        expect(describeKeyCost(ENTRY_KEY, { mode: 'bid' }).buyPrice).toBe(nextPriceUp(15000));
        // Asking for the other side is asking for an exact price
        expect(describeKeyCost(ENTRY_KEY, { mode: 'ask' }).buyPrice).toBe(20000);
    });

    test('the craft basis follows the global side too, and its cache misses when the tick flips', () => {
        settings.keyPricingMode = 'craft';
        settings.pricingMode = 'patientBuy';
        settings.patientTickBuy = true;

        // No recipe, so the craft basis settles on the market quote
        expect(getKeyUnitCost(ENTRY_KEY)).toBe(nextPriceUp(15000));
        settings.patientTickBuy = false;
        expect(getKeyUnitCost(ENTRY_KEY)).toBe(15000);
    });

    test('the craft basis ticks its recipe materials too, not just a keyless market quote', () => {
        settings.keyPricingMode = 'craft';
        settings.pricingMode = 'patientBuy';
        settings.patientTickBuy = true;

        // Essence bids at 900; a patient buy queues one tick above it
        const tickedEssence = nextPriceUp(900);
        expect(tickedEssence).toBeGreaterThan(900);
        expect(describeKeyCost(CHEST_KEY).craftCost).toBe(5 * tickedEssence);
    });

    test('with the tick off, the craft basis prices its materials at the exact bid', () => {
        settings.keyPricingMode = 'craft';
        settings.pricingMode = 'patientBuy';
        settings.patientTickBuy = false;

        expect(describeKeyCost(CHEST_KEY).craftCost).toBe(4500);
    });

    test('an explicit mode on the craft basis prices materials at the exact side, never ticked', () => {
        settings.keyPricingMode = 'craft';
        settings.pricingMode = 'patientBuy';
        settings.patientTickBuy = true;

        // The setting resolves to 'bid'; asking for 'ask' explicitly is asking
        // for an exact book price, both for the key and for its materials
        expect(describeKeyCost(CHEST_KEY, { mode: 'ask' }).craftCost).toBe(5000);
    });

    test('synced also ticks the craft-cost comparison, even though its basis stays market', () => {
        // 'synced' stays on the market basis for the KEY itself, but the same
        // "does this mode follow the global side" gate governs the materials
        // priced for the buy-vs-craft comparison, so they tick the same way
        // craft's materials do
        settings.keyPricingMode = 'synced';
        settings.pricingMode = 'patientBuy';
        settings.patientTickBuy = true;

        const cost = describeKeyCost(CHEST_KEY);
        expect(cost.basis).toBe('market');
        expect(cost.craftCost).toBe(5 * nextPriceUp(900));
    });

    test('an explicit bid setting is an exact side and is never moved', () => {
        settings.keyPricingMode = 'bid';
        settings.pricingMode = 'patientBuy';
        settings.patientTickBuy = true;

        expect(describeKeyCost(ENTRY_KEY).buyPrice).toBe(15000);
        expect(getKeyUnitCost(ENTRY_KEY)).toBe(15000);
    });

    test('with the tick off, synced is exact', () => {
        settings.keyPricingMode = 'synced';
        settings.pricingMode = 'patientBuy';

        expect(getKeyUnitCost(ENTRY_KEY)).toBe(15000);
    });

    test('keys are only bought, so the sell tick alone never moves one', () => {
        settings.keyPricingMode = 'synced';
        settings.pricingMode = 'patientBuy';
        settings.patientTickSell = true;

        expect(describeKeyCost(ENTRY_KEY).buyPrice).toBe(15000);
        settings.keyPricingMode = 'craft';
        expect(describeKeyCost(CHEST_KEY).craftCost).toBe(4500);
    });

    test('an instant global buy side has no queue to jump', () => {
        settings.keyPricingMode = 'synced';
        settings.patientTickBuy = true;

        expect(getKeyUnitCost(ENTRY_KEY)).toBe(20000);
    });
});

describe('describeKeyCost', () => {
    test('on the market basis, charges the market price even when crafting is cheaper', () => {
        // 'ask' is a market-basis mode: the market price is charged full stop,
        // never compared against the recipe. `craftCost` and `savings` are
        // still reported so a display can say crafting would have been
        // cheaper, but `unitCost` is never the craft cost here.
        const cost = describeKeyCost(CHEST_KEY);

        expect(cost.buyPrice).toBe(8000);
        expect(cost.craftCost).toBe(5000);
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(8000);
        expect(cost.savings).toBe(3000);
        expect(cost.itemName).toBe('Chimerical Chest Key');
    });

    test('prefers buying when the market undercuts the recipe', () => {
        market.book[CHEST_KEY] = { ask: 3000, bid: 2500 };

        const cost = describeKeyCost(CHEST_KEY);

        expect(cost.craftCost).toBe(5000);
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(3000);
        expect(cost.savings).toBe(2000);
    });

    test('reports the crafting time in seconds rather than folding it into the cost', () => {
        const cost = describeKeyCost(CHEST_KEY);

        // One 60s action per key at no efficiency, and the cost is materials only
        expect(cost.craftSeconds).toBe(60);
        expect(cost.craftCost).toBe(5000);
        expect(cost.craftActionHrid).toBe('/actions/crafting/chimerical_chest_key');
    });

    test('a key with no recipe can only be bought', () => {
        const cost = describeKeyCost(ENTRY_KEY);

        expect(cost.craftCost).toBeNull();
        expect(cost.craftSeconds).toBeNull();
        expect(cost.buyPrice).toBe(20000);
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(20000);
        expect(cost.savings).toBe(0);
    });

    test('a key nobody is selling can still be crafted', () => {
        const cost = describeKeyCost(PIRATE_KEY);

        expect(cost.buyPrice).toBeNull();
        expect(cost.craftCost).toBe(5000);
        expect(cost.cheaper).toBe('craft');
        expect(cost.unitCost).toBe(5000);
        expect(cost.savings).toBe(0);
    });

    test('a key with neither a price nor a recipe is uncosted, not free', () => {
        const cost = describeKeyCost(SINISTER_KEY);

        expect(cost.buyPrice).toBeNull();
        expect(cost.craftCost).toBeNull();
        expect(cost.cheaper).toBeNull();
        expect(cost.unitCost).toBeNull();
    });

    test('the pricing mode setting decides both sides, and can flip the verdict', () => {
        settings.keyPricingMode = 'bid';

        const cost = describeKeyCost(CHEST_KEY);

        expect(cost.pricingMode).toBe('bid');
        // Bid on the key is 4000, and the materials at bid come to 4500
        expect(cost.buyPrice).toBe(4000);
        expect(cost.craftCost).toBe(4500);
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(4000);
    });

    test('an explicit mode overrides the setting, and stays on the market basis', () => {
        settings.keyPricingMode = 'bid';

        const cost = describeKeyCost(CHEST_KEY, { mode: 'ask' });

        expect(cost.pricingMode).toBe('ask');
        expect(cost.buyPrice).toBe(8000);
        expect(cost.craftCost).toBe(5000);
        // An explicit `mode` with no `basis` resolves to the market basis (see
        // `describeKeyCost`'s docstring), so the market price is charged even
        // though the recipe is cheaper here.
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(8000);
    });

    test('the market basis buys even when the recipe comes to exactly the same gold', () => {
        market.book[CHEST_KEY] = { ask: 5000, bid: 5000 };

        const cost = describeKeyCost(CHEST_KEY);

        expect(cost.craftCost).toBe(5000);
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(5000);
        expect(cost.savings).toBe(0);
    });

    test('artisan-style material reduction lands in the craft cost', () => {
        game.initClientData.actionDetailMap['/actions/crafting/chimerical_chest_key'] = essenceRecipe(CHEST_KEY, 4);

        expect(describeKeyCost(CHEST_KEY).craftCost).toBe(4000);
    });
});

describe('describeKeyCost prices the direct recipe only', () => {
    const LOG = '/items/test_log';
    const LUMBER = '/items/test_lumber';
    const DIRECT_KEY = '/items/test_direct_key';

    /**
     * Wires in a recipe shaped like the maintainer's entry-key report: coin
     * plus a material (lumber) that is itself cheaper to craft (from logs)
     * than to buy. A recursive planner would craft the lumber; a key cost must
     * buy it, so the two disagree unless the fix holds.
     */
    function addDirectKeyFixture() {
        game.itemDetails[LOG] = { name: 'Test Log', isTradable: true };
        game.itemDetails[LUMBER] = { name: 'Test Lumber', isTradable: true };
        game.itemDetails[DIRECT_KEY] = { name: 'Test Direct Key', isTradable: true };

        game.initClientData.actionDetailMap['/actions/crafting/test_lumber'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/wood',
            inputItems: [{ itemHrid: LOG, count: 2 }],
            outputItems: [{ itemHrid: LUMBER, count: 1 }],
            levelRequirement: { skillHrid: '/skills/crafting', level: 1 },
        };
        game.initClientData.actionDetailMap['/actions/crafting/test_direct_key'] = {
            type: '/action_types/crafting',
            category: '/action_categories/crafting/key',
            inputItems: [
                { itemHrid: '/items/coin', count: 100 },
                { itemHrid: LUMBER, count: 2 },
            ],
            outputItems: [{ itemHrid: DIRECT_KEY, count: 1 }],
            levelRequirement: { skillHrid: '/skills/crafting', level: 60 },
        };

        // Lumber is dear to buy (500) but cheap to craft (2 logs @ 50 = 100) —
        // the exact shape a recursive planner would arbitrage and a key cost
        // must not.
        market.book[LOG] = { ask: 50, bid: 40 };
        market.book[LUMBER] = { ask: 500, bid: 400 };
    }

    test('a material cheaper to craft than to buy is still bought, not recursively crafted', () => {
        addDirectKeyFixture();

        const cost = describeKeyCost(DIRECT_KEY, { mode: 'ask', basis: 'craft' });

        // 100 coin + 2 lumber at the market ask (500 each) = 1100. A recursive
        // planner would instead craft the lumber from logs (100 per lumber)
        // and answer 100 + 200 = 300 — this is the bug being fixed.
        expect(cost.craftCost).toBe(1100);
    });

    test.each(['market', 'vendor'])('a custom buy price set for the key itself wins (%s valuation)', (mode) => {
        addDirectKeyFixture();
        market.book[DIRECT_KEY] = { ask: 9000, bid: 8000 };
        game.itemDetails[DIRECT_KEY].sellPrice = 50;
        ironCow.mode = mode;
        settings.patientTickBuy = true;
        try {
            for (const price of [700, 0]) {
                customPrices.buy[DIRECT_KEY] = price;
                expect(describeKeyCost(DIRECT_KEY, { mode: 'ask', basis: 'market' }).unitCost).toBe(price);
                expect(describeKeyCost(DIRECT_KEY, { mode: 'bid', basis: 'market' }).unitCost).toBe(price);
            }
        } finally {
            delete customPrices.buy[DIRECT_KEY];
            ironCow.mode = 'market';
            settings.patientTickBuy = false;
        }
    });

    test('a custom buy price set for a material is used, as the tooltip does', () => {
        addDirectKeyFixture();
        customPrices.buy[LUMBER] = 300;
        try {
            const cost = describeKeyCost(DIRECT_KEY, { mode: 'ask', basis: 'craft' });
            // 100 coin + 2 lumber at the player's own 300, not the 500 ask
            expect(cost.craftCost).toBe(700);
        } finally {
            delete customPrices.buy[LUMBER];
        }
    });

    test('matches the formula the item tooltip own-use line uses for the same recipe', () => {
        addDirectKeyFixture();
        player.artisan = 0.1;

        const cost = describeKeyCost(DIRECT_KEY, { mode: 'ask', basis: 'craft' });

        // tooltip-prices.js's own-use line (ownUseCompare, fed by
        // profit-calculator's calculateMaterialCosts) prices every regular
        // input — coin included — at the market, reduced by artisan, and never
        // recurses into how an input is made. That is exactly this formula.
        const expected = 100 * (1 - player.artisan) + 500 * 2 * (1 - player.artisan);
        expect(cost.craftCost).toBeCloseTo(expected);
    });

    test('a material with no market price nulls the whole craft cost, never falls back to crafting it', () => {
        addDirectKeyFixture();
        delete market.book[LUMBER];

        const cost = describeKeyCost(DIRECT_KEY, { mode: 'ask', basis: 'craft' });

        // Lumber is craftable from logs (which do have a price) but a key cost
        // never substitutes that; an unpriced material rejects the whole
        // recipe. With no market quote for the key either, it is genuinely
        // uncosted rather than free.
        expect(cost.craftCost).toBeNull();
        expect(cost.unitCost).toBeNull();
    });
});

describe('describeKeyCosts', () => {
    test('costs several keys at once and skips repeats', () => {
        const costs = describeKeyCosts([CHEST_KEY, ENTRY_KEY, CHEST_KEY, null]);

        expect(costs.size).toBe(2);
        // Both are market-basis (default 'ask'): the market price wins for
        // both, even though crafting the chest key would be cheaper.
        expect(costs.get(CHEST_KEY).cheaper).toBe('buy');
        expect(costs.get(ENTRY_KEY).cheaper).toBe('buy');
    });
});

describe('formatKeyCostNote', () => {
    const plain = { formatNumber: (value) => String(Math.round(value)), formatSeconds: (s) => `${s}s` };

    test('names both sides and the one that was used', () => {
        // Default 'ask' is a market-basis mode, so the market price is used
        // even though crafting is cheaper here — the note must say so without
        // claiming the figure charged is the cheaper one.
        const note = formatKeyCostNote(describeKeyCost(CHEST_KEY), plain);

        expect(note).toBe('craft 5000 (60s) ea vs buy 8000 — using bought, crafting would save 3000 ea');
    });

    test('says the plain savings when the route used is also the cheaper side', () => {
        settings.keyPricingMode = 'craft';
        const note = formatKeyCostNote(describeKeyCost(CHEST_KEY), plain);

        expect(note).toBe('craft 5000 (60s) ea vs buy 8000 — using crafted, saves 3000 ea');
    });

    test('says which side is missing when only one exists', () => {
        expect(formatKeyCostNote(describeKeyCost(ENTRY_KEY), plain)).toBe('buy 20000 ea — no recipe, using bought');
        expect(formatKeyCostNote(describeKeyCost(PIRATE_KEY), plain)).toBe(
            'craft 5000 (60s) ea — not on the market, using crafted'
        );
    });

    test('says nothing about a key it could not cost', () => {
        expect(formatKeyCostNote(describeKeyCost(SINISTER_KEY), plain)).toBe('');
        expect(formatKeyCostNote(null, plain)).toBe('');
    });
});

describe('getKeyPricingMode', () => {
    test('falls back to ask when the setting is unset', () => {
        settings.keyPricingMode = '';
        expect(getKeyPricingMode()).toBe('ask');
    });

    test('never answers with the raw setting, so a price map lookup cannot come back undefined', () => {
        settings.keyPricingMode = 'craft';
        expect(['ask', 'bid']).toContain(getKeyPricingMode());

        settings.keyPricingMode = 'synced';
        settings.pricingMode = 'patientBuy';
        expect(getKeyPricingMode()).toBe('bid');
    });
});

describe('resolveKeyPricing', () => {
    test('the two stored modes the setting shipped with are passed through untouched', () => {
        settings.keyPricingMode = 'ask';
        expect(resolveKeyPricing()).toEqual({ setting: 'ask', priceSide: 'ask', basis: 'market' });

        settings.keyPricingMode = 'bid';
        expect(resolveKeyPricing()).toEqual({ setting: 'bid', priceSide: 'bid', basis: 'market' });
    });

    test('a legacy stored mode ignores the general pricing setting entirely', () => {
        settings.keyPricingMode = 'ask';
        settings.pricingMode = 'patientBuy';

        expect(resolveKeyPricing().priceSide).toBe('ask');
        expect(describeKeyCost(CHEST_KEY).buyPrice).toBe(8000);
    });

    test('synced follows the general setting buy side', () => {
        settings.keyPricingMode = 'synced';

        settings.pricingMode = 'hybrid';
        expect(resolveKeyPricing()).toEqual({ setting: 'synced', priceSide: 'ask', basis: 'market' });

        settings.pricingMode = 'patientBuy';
        expect(resolveKeyPricing()).toEqual({ setting: 'synced', priceSide: 'bid', basis: 'market' });
    });

    test('craft prices its materials on the general buy side', () => {
        settings.keyPricingMode = 'craft';

        settings.pricingMode = 'hybrid';
        expect(resolveKeyPricing()).toEqual({ setting: 'craft', priceSide: 'ask', basis: 'craft' });

        settings.pricingMode = 'patientBuy';
        expect(resolveKeyPricing()).toEqual({ setting: 'craft', priceSide: 'bid', basis: 'craft' });
    });

    test('a stored value nobody recognises lands on ask instead of breaking key valuation', () => {
        settings.keyPricingMode = 'midpoint-ish';
        expect(resolveKeyPricing()).toEqual({ setting: 'ask', priceSide: 'ask', basis: 'market' });
        expect(describeKeyCost(CHEST_KEY).buyPrice).toBe(8000);
    });
});

describe('the synced pricing mode', () => {
    test('values a key the way the general setting buys', () => {
        settings.keyPricingMode = 'synced';
        settings.pricingMode = 'patientBuy';

        const cost = describeKeyCost(CHEST_KEY);

        expect(cost.basis).toBe('market');
        expect(cost.pricingMode).toBe('bid');
        expect(cost.buyPrice).toBe(4000);
        expect(cost.craftCost).toBe(4500);
        // Same answer 'bid' gives, which is the point of syncing
        expect(cost.unitCost).toBe(4000);
    });
});

describe('the craft pricing mode', () => {
    test('takes the craft cost even when the market is cheaper', () => {
        settings.keyPricingMode = 'craft';
        // Ask 8000 against 5000 of essence: the market basis would still prefer
        // the craft here, so drop the key's ask below the recipe to prove the
        // basis is deciding rather than the comparison.
        market.book[CHEST_KEY] = { ask: 1000, bid: 900 };

        const cost = describeKeyCost(CHEST_KEY);

        expect(cost.basis).toBe('craft');
        expect(cost.buyPrice).toBe(1000);
        expect(cost.craftCost).toBe(5000);
        expect(cost.cheaper).toBe('craft');
        expect(cost.unitCost).toBe(5000);
    });

    test('reports a recipe with an unpriced material as unpriced, and falls back to the market', () => {
        settings.keyPricingMode = 'craft';
        delete market.book[ESSENCE];

        const cost = describeKeyCost(CHEST_KEY);

        // Never a partial total with a free material in it
        expect(cost.craftCost).toBeNull();
        // ...and never a free key either: the replacement cost is what is left
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(8000);
    });

    test('falls back to the market for a key that has no recipe at all', () => {
        settings.keyPricingMode = 'craft';

        const cost = describeKeyCost(ENTRY_KEY);

        expect(cost.craftCost).toBeNull();
        expect(cost.cheaper).toBe('buy');
        expect(cost.unitCost).toBe(20000);
    });

    test('a key with no recipe and no market is still uncosted, not free', () => {
        settings.keyPricingMode = 'craft';

        const cost = describeKeyCost(SINISTER_KEY);

        expect(cost.unitCost).toBeNull();
    });
});

describe('getKeyUnitCost', () => {
    test('is the market side on every market basis', () => {
        expect(getKeyUnitCost(CHEST_KEY)).toBe(8000);

        settings.keyPricingMode = 'bid';
        invalidateKeyCostCache();
        expect(getKeyUnitCost(CHEST_KEY)).toBe(4000);

        settings.keyPricingMode = 'synced';
        settings.pricingMode = 'patientBuy';
        expect(getKeyUnitCost(CHEST_KEY)).toBe(4000);
    });

    test.each([
        ['a real Iron Cow', { real: true }, 5000],
        ['Iron Cow Mode', { modeOn: true }, 5000],
        ['neither', {}, 8000],
    ])('%s: a stored ask setting costs the key at', (_name, flags, cost) => {
        Object.assign(ironCow, flags);
        expect(getKeyUnitCost(CHEST_KEY)).toBe(cost);
        expect(settings.keyPricingMode).toBe('ask');
    });

    // Essence sells to a vendor for 5, so a crafted chest key takes five of them at that
    test.each([
        ['crafted from vendor values', CHEST_KEY, 25],
        ['no recipe, no quote: unpriced, not free', SINISTER_KEY, null],
    ])('a real Iron Cow on vendor values, %s', (_name, keyHrid, cost) => {
        Object.assign(ironCow, { real: true, mode: 'vendor' });
        game.itemDetails[ESSENCE].sellPrice = 5;
        expect(getKeyUnitCost(keyHrid)).toBe(cost);
    });

    test('is the craft cost on the craft basis', () => {
        settings.keyPricingMode = 'craft';
        expect(getKeyUnitCost(CHEST_KEY)).toBe(5000);
    });

    test('falls back to the recipe on a market basis when the key has no quote', () => {
        delete market.book[CHEST_KEY];
        invalidateKeyCostCache();

        // The sim reads a null as a free key; the recipe is the replacement cost
        expect(getKeyUnitCost(CHEST_KEY)).toBe(5000);
        expect(describeKeyCost(CHEST_KEY).unitCost).toBe(5000);
    });

    test('is null, never zero, for a key nothing can price', () => {
        expect(getKeyUnitCost(SINISTER_KEY)).toBeNull();
        expect(getKeyUnitCost(null)).toBeNull();
    });

    test('caches the craft basis per market side, so changing the setting is not a stale read', () => {
        settings.keyPricingMode = 'craft';
        expect(getKeyUnitCost(CHEST_KEY)).toBe(5000);

        settings.pricingMode = 'patientBuy';
        expect(getKeyUnitCost(CHEST_KEY)).toBe(4500);
    });

    test('does not serve one character the craft cost priced for another', () => {
        // A craft cost is personal, and this cache outlives a character switch:
        // net worth, the badges, the tooltip and the chest model all read it
        settings.keyPricingMode = 'craft';
        expect(getKeyUnitCost(CHEST_KEY)).toBe(5000);

        // An alt with artisan tea up buys a fifth fewer materials
        player.id = 'char-2';
        player.artisan = 0.2;
        expect(getKeyUnitCost(CHEST_KEY)).toBe(4000);
    });

    test('does not cache a key nothing could price yet', () => {
        // The market snapshot loads asynchronously, so the first badge pass can
        // legitimately see an empty book; a cached null leaves every `?? 0`
        // downstream deducting a free key for the rest of the minute
        settings.keyPricingMode = 'craft';
        expect(getKeyUnitCost(SINISTER_KEY)).toBeNull();

        market.book[SINISTER_KEY] = { ask: 700, bid: 500 };
        expect(getKeyUnitCost(SINISTER_KEY)).toBe(700);
    });
});

describe('a key costed from estimated materials', () => {
    test('is flagged on the craft basis, and the flag survives the cache', () => {
        settings.keyPricingMode = 'craft';
        market.estimated.add(ESSENCE);

        const cost = describeKeyCost(CHEST_KEY);
        expect(cost).toMatchObject({ unitCost: 5000, estimated: true, estimatedMaterials: [ESSENCE] });
        expect(getKeyCostInfo(CHEST_KEY)).toEqual({ unitCost: 5000, estimated: true });
        // The second read comes from the cache and says the same
        expect(getKeyCostInfo(CHEST_KEY)).toEqual({ unitCost: 5000, estimated: true });
        expect(getKeyUnitCost(CHEST_KEY)).toBe(5000);
    });

    test('is whole when every material is a listed price', () => {
        settings.keyPricingMode = 'craft';

        expect(describeKeyCost(CHEST_KEY).estimated).toBe(false);
        expect(getKeyCostInfo(CHEST_KEY)).toEqual({ unitCost: 5000, estimated: false });
    });

    test('a market quote is never a guess, even with estimated materials around', () => {
        market.estimated.add(ESSENCE);

        expect(describeKeyCost(CHEST_KEY)).toMatchObject({
            unitCost: 8000,
            cheaper: 'buy',
            estimated: false,
            // The recipe is still priced from a guess, which a craft-vs-buy line beside the quote can mark
            estimatedMaterials: [ESSENCE],
        });
        expect(getKeyCostInfo(CHEST_KEY)).toEqual({ unitCost: 8000, estimated: false });
    });

    test('a key with no quote falls back to the recipe and is flagged', () => {
        delete market.book[CHEST_KEY];
        market.estimated.add(ESSENCE);

        expect(getKeyCostInfo(CHEST_KEY)).toEqual({ unitCost: 5000, estimated: true });
    });

    test('a key nothing can price is unpriced, not estimated', () => {
        expect(getKeyCostInfo(SINISTER_KEY)).toEqual({ unitCost: null, estimated: false });
        expect(getKeyCostInfo(null)).toEqual({ unitCost: null, estimated: false });
    });
});
