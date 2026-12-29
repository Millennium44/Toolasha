/** @vitest-environment happy-dom */
/**
 * The orange half of the inventory dot: crafting the held item, or enhancing the held copy, beats selling it.
 *
 * The craft routes are the real tooltip module's on a mocked game, so the pricing rules are the ones under test;
 * the alchemy figure is a fixture (it has its own tests).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const world = vi.hoisted(() => ({
    settings: {},
    gameData: null,
    recipes: [],
    inventory: [],
    characterId: 7,
    ironCow: false,
    stamp: 1,
    bids: {},
    asks: {},
    mode: 'hybrid',
    gear: 'a',
    sources: {},
    profits: {},
    profitCalls: [],
    quotes: 0,
    enhance: {},
    books: {},
    alchemy: {},
    onProfit: null,
    bounded: [],
    providers: new Map(),
    anySettingListeners: new Set(),
    priceListeners: new Set(),
    dmListeners: new Map(),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key in world.settings ? world.settings[key] : fallback),
        getSetting: (key) => world.settings[key],
        onAnySettingChange: (cb) => {
            world.anySettingListeners.add(cb);
            return () => world.anySettingListeners.delete(cb);
        },
        onSettingsLoaded: () => () => {},
        COLOR_TEXT_SECONDARY: '#888888',
        COLOR_TOOLTIP_PROFIT: '#047857',
        COLOR_TOOLTIP_INFO: '#2563eb',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => world.gameData,
        getCurrentCharacterId: () => world.characterId,
        getSkills: () => [{ skillHrid: '/skills/crafting', level: 60 }],
        getInventory: () => world.inventory,
        getItemDetails: (hrid) => world.gameData?.itemDetailMap?.[hrid],
        on: (event, cb) => {
            if (!world.dmListeners.has(event)) world.dmListeners.set(event, new Set());
            world.dmListeners.get(event).add(cb);
        },
        off: (event, cb) => world.dmListeners.get(event)?.delete(cb),
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0) => {
            const ask = world.asks[`${hrid}:${level}`] ?? null;
            const bid = world.bids[`${hrid}:${level}`] ?? null;
            return ask === null && bid === null ? null : { ask, bid };
        },
        on: (cb) => world.priceListeners.add(cb),
        off: (cb) => world.priceListeners.delete(cb),
    },
}));
vi.mock('./inventory-badge-manager.js', () => ({
    default: {
        registerProvider: (name, fn) => world.providers.set(name, fn),
        unregisterProvider: (name) => world.providers.delete(name),
    },
}));
vi.mock('../market/estimated-listing-age.js', () => ({
    default: { cachedBookSide: (hrid, level) => world.books[`${hrid}:${level}`] ?? null },
}));
vi.mock('../market/alchemy-instead-of-buying.js', () => ({
    sourceSupply: () => null,
    GOLD_RATE_SETTING: 'actionPanel_craftingPlanGoldPerHour',
    SELLING_SETTING: 'itemTooltip_alchemyInsteadOfSelling',
    pricingSignature: () => world.mode,
    itemAlchemyActions: (hrid) => (world.alchemy[hrid] ? ['transmute'] : []),
    alchemySetupSignature: () => 'setup',
}));
vi.mock('../market/alchemy-hour-bound.js', () => ({
    measureItem: async () => false,
    VOLUME_DWELL_MS: 250,
    beatsSellingHourText: () => '',
    boundCraftRouteHour: (hrid) => {
        world.bounded.push(hrid);
        return { perHour: null, label: 'rarely sold' };
    },
}));
vi.mock('../market/transmute-beats-selling.js', () => ({
    alchemyBeatsSelling: (hrid) =>
        world.alchemy[hrid] ? { gainPerHour: world.alchemy[hrid], gainPerUnit: 1, actionType: 'transmute' } : null,
    alchemyBeatsSellingText: (gain) => `Transmuting beats selling: +${gain}/hr over your gold rate`,
    heldCopiesGainText: (perUnit, held) =>
        held > 0 && perUnit > 0 ? `Your ${held}: +${Math.round(perUnit * held)} over selling them` : '',
}));
vi.mock('../market/profit-calculator.js', () => ({
    default: {
        calculateProfit: async (itemHrid, options) => {
            world.profitCalls.push(options.actionHrid);
            await world.onProfit?.();
            return world.profits[options.actionHrid] ?? null;
        },
    },
}));
vi.mock('../combat-sim/direct-enhancement-cost.js', () => ({
    quoteDirectEnhancement: (hrid, from, to) => {
        world.quotes += 1;
        return world.enhance[`${hrid}:${to}`] ?? null;
    },
}));
vi.mock('../actions/production-arbitrage.js', () => ({ productionRecipes: () => world.recipes }));
vi.mock('../actions/craft-enhance.js', () => ({
    craftEnhanceFingerprint: ({ priceStamp, priceVersion }) =>
        `fp:${priceStamp}:${priceVersion ?? world.stamp}:${world.gear}:${world.characterId}`,
    craftEnhancePriceStamp: () => `${world.stamp}:0`,
    enhanceWithDrinks: (quote) => quote,
    enhancingDrinkCost: () => ({ costPerHour: 0, unpriced: [], drinks: [] }),
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getAutoDetectedParams: () => ({}) }));
vi.mock('../../utils/market-data.js', () => {
    // The real modes: which book side each pricing mode takes for a buy and for a sale
    const getPricingMode = (context, side) =>
        ({
            conservative: { buy: 'ask', sell: 'bid' },
            hybrid: { buy: 'ask', sell: 'ask' },
            optimistic: { buy: 'bid', sell: 'ask' },
            patientBuy: { buy: 'bid', sell: 'bid' },
        })[world.mode][side];
    return {
        getPricingMode,
        getItemPriceInfo: (hrid, { enhancementLevel = 0, side = 'sell' } = {}) => {
            const book = getPricingMode('profit', side) === 'ask' ? world.asks : world.bids;
            const price = book[`${hrid}:${enhancementLevel}`];
            return price > 0 ? { price, source: world.sources[hrid] ?? 'book' } : { price: null, source: null };
        },
    };
});
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => Math.floor(price * 0.98),
    outputTaxRate: () => 0.02,
}));
vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => world.ironCow,
}));
vi.mock('../../utils/background-work.js', () => ({
    yieldToEventLoop: () => new Promise((resolve) => setTimeout(resolve, 0)),
}));

const dots = (await import('./transmute-dots.js')).default;
const { clearCraftSellCache, buyerBacking } = await import('../market/craft-instead-of-selling.js');
const tooltipPrices = (await import('../market/tooltip-prices.js')).default;

const ORE = '/items/ore';
const SWORD = '/items/sword';
const BLADE = '/items/blade';
const ROCK = '/items/rock';
const BAR = '/items/bar';
const BLADE_ACTION = '/actions/crafting/blade';
const TEAL = '#26d0aa';
const ORANGE = '#ff8c1a';

const line = (itemHrid, amount, askPrice, extra = {}) => ({
    itemHrid,
    amount,
    baseAmount: amount,
    askPrice,
    totalCost: askPrice * amount,
    ...extra,
});
/** One product a second, sold at 1000 before tax */
const profitOf = (actionHrid, materials) => {
    const perHour = 3600;
    const mat = materials.reduce((sum, m) => sum + m.totalCost, 0) * perHour;
    return {
        actionHrid,
        totalItemsPerHour: perHour,
        outputAmount: 1,
        materialCostPerHour: mat,
        revenuePerHour: 1000 * perHour,
        outputPrice: 1000,
        priceAfterTax: 980,
        profitPerHour: 980 * perHour - mat,
        teaCosts: [],
        materialCosts: materials,
    };
};
const stack = (itemHrid, count, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: '/item_locations/inventory',
});

function setupGame() {
    world.settings = { inventory_craftDots: true, actionPanel_craftingPlanGoldPerHour: 1000 };
    world.characterId = 7;
    world.ironCow = false;
    world.stamp = 1;
    world.gameData = {
        itemDetailMap: {
            [ORE]: { name: 'Ore', isTradable: true },
            [BLADE]: { name: 'Azure Blade', isTradable: true },
            [SWORD]: { name: 'Sword', isTradable: true, enhancementCosts: [{ itemHrid: BAR, count: 1 }] },
            [ROCK]: { name: 'Rock', isTradable: true },
            [BAR]: { name: 'Bar', isTradable: true },
        },
    };
    world.recipes = [
        {
            actionHrid: BLADE_ACTION,
            itemHrid: BLADE,
            skill: { skillHrid: '/skills/crafting' },
            action: { inputItems: [{ itemHrid: ORE, count: 3 }], levelRequirement: { level: 10 } },
        },
    ];
    world.inventory = [stack(ORE, 7), stack(SWORD, 2), stack(ROCK, 5)];
    world.sources = {};
    world.bids = {
        [`${ORE}:0`]: 102,
        [`${BLADE}:0`]: 1000,
        [`${SWORD}:0`]: 1000,
        [`${SWORD}:5`]: 5000,
        [`${BAR}:0`]: 50,
    };
    world.profits = { [BLADE_ACTION]: profitOf(BLADE_ACTION, [line(ORE, 3, 120)]) };
    world.enhance = { [`${SWORD}:5`]: { cost: 200, seconds: 60, xp: 1, xpKnown: true } };
    world.asks = { ...world.bids };
    world.mode = 'hybrid';
    world.gear = 'a';
    world.books = {};
    world.alchemy = {};
    world.onProfit = null;
    world.profitCalls = [];
    world.quotes = 0;
}

const tile = (hrid, level = '') => {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__x';
    el.innerHTML =
        `<svg><use href="/sprite.svg#${hrid.slice('/items/'.length)}"></use></svg>` +
        (level ? `<div class="Item_enhancementLevel__y">${level}</div>` : '');
    return el;
};
const grid = (...tiles) => {
    document.body.textContent = '';
    const inv = document.createElement('div');
    inv.className = 'Inventory_items__z';
    tiles.forEach((t) => inv.appendChild(t));
    document.body.appendChild(inv);
    return inv;
};
const dotOf = (el) => el.querySelector('.toolasha-transmute-dot');
const colorsOf = (el) => [...el.querySelectorAll('.toolasha-transmute-dot')].map((dot) => dot.style.background);
const colorOf = (el) => dotOf(el)?.style.background;
const settle = () => vi.advanceTimersByTimeAsync(3000);
const drop = (key) => {
    delete world.bids[key];
    delete world.asks[key];
};
const price = (key, value) => {
    world.bids[key] = value;
    world.asks[key] = value;
};
const move = () => {
    world.stamp += 1;
    world.priceListeners.forEach((cb) => cb());
};
const fire = (event) => world.dmListeners.get(event)?.forEach((cb) => cb());
const set = async (key, value) => {
    world.settings[key] = value;
    world.anySettingListeners.forEach((cb) => cb());
    await settle();
};
/** A price move, then long enough for the gap between price reworks to pass */
const priceUpdate = async () => {
    move();
    await vi.advanceTimersByTimeAsync(40_000);
};
const start = async (...tiles) => {
    grid(...tiles);
    dots.initialize();
    await settle();
};

beforeEach(() => {
    vi.useFakeTimers();
    setupGame();
    world.providers.clear();
    world.anySettingListeners.clear();
    world.priceListeners.clear();
    world.dmListeners.clear();
    clearCraftSellCache();
});

afterEach(() => {
    dots.cleanup();
    vi.useRealTimers();
});

describe('orange dot', () => {
    test('drawing holds nothing to supply; a hover does', async () => {
        world.bounded = [];
        const ore = tile(ORE);
        await start(ore);
        world.providers.get('transmute-dots')(ore);
        expect(world.bounded).toEqual([]);
        dotOf(ore).dispatchEvent(new Event('pointerenter'));
        expect(world.bounded).toEqual([ORE]);
        expect(dotOf(ore).title).toMatch(/^Craft into Azure Blade \(rarely sold\)\n/);
    });

    test('a craft that beats selling, with the route and what the held stack earns', async () => {
        const ore = tile(ORE);
        const rock = tile(ROCK);
        await start(ore, rock);
        expect(colorOf(ore)).toBe(ORANGE);
        // 980 sale - 3 x 99 held - 1 s of time, per 3 units, one product a second: 2.5M an hour
        expect(dotOf(ore).title).toMatch(/^Craft into Azure Blade: \+2\.\d+M\/hr over your gold rate\n/);
        // 7 held, 3 a craft: two crafts use 6
        expect(dotOf(ore).title).toContain('Your 7: +1.4K over selling the 6 used');
        expect(dotOf(rock)).toBeNull();
    });

    test('a stack smaller than a craft needs buys the rest, and says so', async () => {
        world.inventory = [stack(ORE, 1)];
        const ore = tile(ORE);
        await start(ore);
        expect(dotOf(ore).title).toContain('over selling them (buying 2 more)');
    });

    test('enhancing the held copy, with nothing crafting it', async () => {
        const sword = tile(SWORD);
        await start(sword);
        expect(colorOf(sword)).toBe(ORANGE);
        // (4900 - 980 - 200 - 16.7 time) per copy, one a minute
        expect(dotOf(sword).title).toContain('Enhance to +5: +222.2K/hr over your gold rate');
        expect(dotOf(sword).title).toContain('Your 2: +7407 over selling them');
        expect(world.profitCalls).toEqual([]);
    });

    test('a craft-and-enhance route names both', async () => {
        world.gameData.itemDetailMap[BLADE].enhancementCosts = [{ itemHrid: BAR, count: 1 }];
        drop(`${BLADE}:0`);
        price(`${BLADE}:5`, 100000);
        world.enhance[`${BLADE}:5`] = { cost: 200, seconds: 60, xp: 1, xpKnown: true };
        const ore = tile(ORE);
        await start(ore);
        expect(dotOf(ore).title).toContain('Craft into Azure Blade, enhance to +5: +');
    });

    test('a sale priced at the ask says it is a sell listing, and shows no bid size', async () => {
        world.books[`${BLADE}:0`] = { listings: [{ price: 1000, quantity: 4 }] };
        const ore = tile(ORE);
        await start(ore);
        expect(dotOf(ore).title).toContain('Sale priced as a sell listing, not an instant sale');
        expect(dotOf(ore).title).not.toContain('Best bid');
    });

    test('the best bid size shows only from a book in memory at the same bid', async () => {
        world.mode = 'conservative';
        world.books[`${BLADE}:0`] = {
            listings: [
                { price: 1000, quantity: 4 },
                { price: 1000, quantity: 8 },
                { price: 990, quantity: 100 },
            ],
        };
        const ore = tile(ORE);
        await start(ore);
        expect(dotOf(ore).title).toContain('Best bid last seen wants 12');
        expect(dotOf(ore).title).not.toContain('sell listing');
        world.books[`${BLADE}:0`] = { listings: [{ price: 1500, quantity: 4 }] };
        await priceUpdate();
        expect(dotOf(ore).title).not.toContain('Best bid');
    });

    test('the dot sits below the stack price, in either color', async () => {
        const ore = tile(ORE);
        await start(ore);
        expect(dotOf(ore).style.top).toBe('15px');
        expect(dotOf(ore).style.right).toBe('3px');
    });

    test('one tile that throws does not stop the rest, or the craft queue', async () => {
        const bad = tile(ROCK);
        bad.querySelector = () => {
            throw new Error('boom');
        };
        const ore = tile(ORE);
        const sword = tile(SWORD);
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await start(bad, ore, sword);
        expect(colorOf(ore)).toBe(ORANGE);
        expect(colorOf(sword)).toBe(ORANGE);
        error.mockRestore();
    });

    test('enhanced and untradable tiles get none', async () => {
        world.gameData.itemDetailMap[ORE].isTradable = false;
        const sword = tile(SWORD, '+3');
        const ore = tile(ORE);
        await start(sword, ore);
        expect(dotOf(sword)).toBeNull();
        expect(dotOf(ore)).toBeNull();
    });

    test.each([
        ['no gold rate', () => (world.settings.actionPanel_craftingPlanGoldPerHour = 0)],
        ['Iron Cow', () => (world.ironCow = true)],
        ['an input with no ask', () => (world.profits[BLADE_ACTION].materialCosts[0].missingPrice = true)],
        [
            'an input priced by the value map',
            () => (world.profits[BLADE_ACTION].materialCosts[0].estimatedPrice = true),
        ],
        ['a product with no order', () => drop(`${BLADE}:0`)],
        ['a held item priced by the value map', () => (world.sources[ORE] = 'value')],
        ['a level too low to start the recipe', () => (world.recipes[0].action.levelRequirement.level = 90)],
    ])('%s: no dot', async (_name, arrange) => {
        world.inventory = [stack(ORE, 1)];
        arrange();
        const ore = tile(ORE);
        await start(ore);
        expect(dotOf(ore)).toBeNull();
    });
});

describe('enhancing the held copy', () => {
    test.each([
        ['no order at +5 or +7', () => drop(`${SWORD}:5`)],
        ['an enhancement material priced by the value map', () => (world.sources[BAR] = 'value')],
        ['an enhancement material with no ask', () => drop(`${BAR}:0`)],
        ['a run that cannot be quoted', () => (world.enhance = {})],
        ['enhancing loses to selling the copy', () => price(`${SWORD}:5`, 1100)],
    ])('%s: no dot', async (_name, arrange) => {
        arrange();
        const sword = tile(SWORD);
        await start(sword);
        expect(dotOf(sword)).toBeNull();
    });

    test('the level with the most per hour is named', async () => {
        price(`${SWORD}:7`, 50_000);
        world.enhance[`${SWORD}:7`] = { cost: 400, seconds: 120, xp: 1, xpKnown: true };
        const sword = tile(SWORD);
        await start(sword);
        expect(dotOf(sword).title).toMatch(/^Enhance to \+7: /);
    });
});

describe('both halves', () => {
    test.each([
        ['alchemy wins', 100_000_000, [TEAL, ORANGE], /^Transmuting[^\n]*\n[\s\S]*Craft into/],
        ['crafting wins', 10, [ORANGE, TEAL], /^Craft into[\s\S]*\nTransmuting/],
    ])('%s: a dot for each, the winner on top, both listed best first', async (_name, gain, colors, order) => {
        world.settings.inventory_transmuteDots = true;
        world.alchemy[ORE] = gain;
        const ore = tile(ORE);
        await start(ore);
        expect(colorsOf(ore)).toEqual(colors);
        const both = [...ore.querySelectorAll('.toolasha-transmute-dot')];
        expect(both.map((dot) => dot.style.top)).toEqual(['15px', '23px']);
        for (const dot of both) expect(dot.title).toMatch(order);
    });

    test('a redraw keeps two dots, swaps them when the winner changes, and drops the one that stops winning', async () => {
        world.settings.inventory_transmuteDots = true;
        world.alchemy[ORE] = 10;
        const ore = tile(ORE);
        await start(ore);
        expect(colorsOf(ore)).toEqual([ORANGE, TEAL]);
        world.alchemy[ORE] = 100_000_000;
        await priceUpdate();
        expect(colorsOf(ore)).toEqual([TEAL, ORANGE]);
        delete world.alchemy[ORE];
        await priceUpdate();
        expect(colorsOf(ore)).toEqual([ORANGE]);
    });

    test('neither wins: no dot', async () => {
        world.settings.inventory_transmuteDots = true;
        const rock = tile(ROCK);
        await start(rock);
        expect(dotOf(rock)).toBeNull();
    });

    test('teal alone with the craft setting off computes no craft figure', async () => {
        world.settings = { inventory_transmuteDots: true, actionPanel_craftingPlanGoldPerHour: 1000 };
        world.alchemy[ORE] = 5;
        const ore = tile(ORE);
        await start(ore);
        expect(colorOf(ore)).toBe(TEAL);
        expect(dotOf(ore).title).not.toContain('Craft');
        expect(world.profitCalls).toEqual([]);
    });

    test('each setting switches its half off and on live; both off clears', async () => {
        world.settings.inventory_transmuteDots = true;
        world.alchemy[ORE] = 10;
        const ore = tile(ORE);
        await start(ore);
        await set('inventory_craftDots', false);
        expect(colorsOf(ore)).toEqual([TEAL]);
        await set('inventory_craftDots', true);
        expect(colorsOf(ore)).toEqual([ORANGE, TEAL]);
        await set('inventory_transmuteDots', false);
        expect(colorsOf(ore)).toEqual([ORANGE]);
        expect(dotOf(ore).title).not.toContain('Transmuting');
        await set('inventory_craftDots', false);
        expect(dotOf(ore)).toBeNull();
        await set('inventory_transmuteDots', true);
        expect(colorOf(ore)).toBe(TEAL);
    });

    test('the module starts with only the craft setting on, and stops clean', async () => {
        const ore = tile(ORE);
        await start(ore);
        expect(world.providers.has('transmute-dots')).toBe(true);
        dots.cleanup();
        expect(dotOf(ore)).toBeNull();
        expect(world.priceListeners.size).toBe(0);
        expect([...world.dmListeners.values()].every((set) => set.size === 0)).toBe(true);
    });
});

describe('late and repeated figures', () => {
    /** Hold the calculator until released */
    const gate = () => {
        let release;
        const held = new Promise((resolve) => (release = resolve));
        world.onProfit = () => held;
        return () => release();
    };

    test('a figure arriving after the tile was rebuilt is drawn on the new tile', async () => {
        const release = gate();
        const old = tile(ORE);
        await start(old);
        const fresh = tile(ORE);
        grid(fresh);
        release();
        await settle();
        expect(colorOf(fresh)).toBe(ORANGE);
    });

    test('a figure arriving after a character switch is not drawn', async () => {
        const release = gate();
        const ore = tile(ORE);
        await start(ore);
        world.characterId = 8;
        world.inventory = [];
        release();
        await settle();
        expect(dotOf(ore)).toBeNull();
    });

    test.each([
        ['the setting went off', () => set('inventory_craftDots', false)],
        ['cleanup', async () => dots.cleanup()],
    ])('a figure arriving after %s is not drawn', async (_name, stop) => {
        const release = gate();
        const ore = tile(ORE);
        await start(ore);
        await stop();
        release();
        await settle();
        expect(dotOf(ore)).toBeNull();
    });

    test('a tile keeps its dot while a new price is worked out, and a rebuilt tile draws it at once', async () => {
        const ore = tile(ORE);
        await start(ore);
        const release = gate();
        await priceUpdate();
        expect(colorOf(ore)).toBe(ORANGE);
        const fresh = tile(ORE);
        grid(fresh);
        world.providers.get('transmute-dots')(fresh);
        expect(colorOf(fresh)).toBe(ORANGE);
        release();
        await settle();
        expect(colorOf(fresh)).toBe(ORANGE);
    });

    test('inventory updates that change nothing a figure reads cost nothing', async () => {
        await start(tile(ORE), tile(SWORD), tile(ROCK));
        const [calls, quotes] = [world.profitCalls.length, world.quotes];
        world.inventory[0].count = 500;
        world.dmListeners.get('items_updated').forEach((cb) => cb());
        await settle();
        expect([world.profitCalls.length, world.quotes]).toEqual([calls, quotes]);
    });

    test('a 300-item bag costs each recipe and each enhancement level once, per price state', async () => {
        const map = {};
        const bids = {};
        const profits = {};
        const enhance = {};
        const recipes = [];
        const bag = [];
        const add = (hrid, extra = {}, held = true) => {
            map[hrid] = { name: hrid, isTradable: true, ...extra };
            bids[`${hrid}:0`] = 1000;
            if (held) bag.push(stack(hrid, 50));
        };
        const gear = { enhancementCosts: [{ itemHrid: BAR, count: 1 }] };
        map[BAR] = { name: 'Bar', isTradable: true };
        bids[`${BAR}:0`] = 50;
        // 100 materials, 80 pieces of gear to enhance, 120 items nothing can be done with
        for (let i = 0; i < 100; i++) add(`/items/mat_${i}`);
        for (let i = 0; i < 80; i++) add(`/items/gear_${i}`, gear);
        for (let i = 0; i < 120; i++) add(`/items/inert_${i}`);
        // 200 recipes of 3 materials each: every material feeds 6
        for (let i = 0; i < 200; i++) {
            const product = `/items/made_${i}`;
            add(product, {}, false);
            bids[`${product}:0`] = 10_000;
            const inputs = [0, 1, 2].map((j) => `/items/mat_${(i + j * 33) % 100}`);
            const actionHrid = `/actions/crafting/made_${i}`;
            recipes.push({
                actionHrid,
                itemHrid: product,
                skill: { skillHrid: '/skills/crafting' },
                action: { inputItems: inputs.map((itemHrid) => ({ itemHrid, count: 1 })) },
            });
            profits[actionHrid] = profitOf(
                actionHrid,
                inputs.map((hrid) => line(hrid, 1, 100))
            );
        }
        for (let i = 0; i < 80; i++) {
            for (const level of [5, 7]) {
                bids[`/items/gear_${i}:${level}`] = 9000;
                enhance[`/items/gear_${i}:${level}`] = { cost: 200, seconds: 60, xp: 1, xpKnown: true };
            }
        }
        world.gameData = { itemDetailMap: map };
        Object.assign(world, { bids, asks: { ...bids }, profits, enhance, recipes, inventory: bag });

        const tiles = bag.map((s) => tile(s.itemHrid));
        grid(...tiles);
        dots.initialize();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(world.profitCalls.length).toBe(200);
        expect(world.quotes).toBe(160);
        expect(document.querySelectorAll('.toolasha-transmute-dot')).toHaveLength(180);

        move();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(world.profitCalls.length).toBe(400);
        expect(world.quotes).toBe(320);
    });
});

describe('a rebuilt tile', () => {
    /** Both halves on, then long enough for the alchemy figure to age out with nothing sweeping */
    const agedOut = async () => {
        world.settings.inventory_transmuteDots = true;
        world.alchemy[ORE] = 10;
        await start(tile(ORE));
        await vi.advanceTimersByTimeAsync(61_000);
        const fresh = tile(ORE);
        grid(fresh);
        return fresh;
    };
    const draw = (el) => world.providers.get('transmute-dots')(el);

    test('keeps its dot while the alchemy figure is stale', async () => {
        const fresh = await agedOut();
        draw(fresh);
        expect(colorOf(fresh)).toBe(ORANGE);
        expect(dotOf(fresh).title).toContain('Transmuting');
    });

    test.each([
        ['another character', () => (world.characterId = 8)],
        ['another gold rate', () => (world.settings.actionPanel_craftingPlanGoldPerHour = 2000)],
        ['another pricing mode', () => (world.mode = 'conservative')],
    ])('is not given a figure held for %s', async (_name, change) => {
        const fresh = await agedOut();
        change();
        draw(fresh);
        expect(dotOf(fresh)).toBeNull();
    });
});

describe('price moves', () => {
    const started = async () => {
        await start(tile(ORE), tile(SWORD));
        expect([world.profitCalls.length, world.quotes]).toEqual([1, 1]);
    };
    const counts = () => [world.profitCalls.length, world.quotes];

    test('a burst within the gap reworks the bag once, after it', async () => {
        await started();
        for (let i = 0; i < 10; i++) {
            move();
            await vi.advanceTimersByTimeAsync(1000);
        }
        expect(counts()).toEqual([1, 1]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(counts()).toEqual([2, 2]);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(counts()).toEqual([2, 2]);
    });

    test.each([
        [
            'gear',
            () => {
                world.gear = 'b';
                fire('items_updated');
            },
        ],
        ['gold rate', () => set('actionPanel_craftingPlanGoldPerHour', 2000)],
    ])('a %s change inside the gap reworks at once', async (_name, change) => {
        await started();
        move();
        await settle();
        await change();
        await settle();
        expect(world.profitCalls.length).toBe(2);
    });

    test('a held stack short of a craft is re-figured at once', async () => {
        await started();
        move();
        world.inventory[0].count = 1;
        fire('items_updated');
        await settle();
        const ore = document.querySelector('.Item_itemContainer__x');
        expect(dotOf(ore).title).toContain('buying 2 more');
    });

    test('a move every second does not keep the run from finishing', async () => {
        for (const hrid of [ROCK, BAR]) {
            world.recipes.push({ ...world.recipes[0], actionHrid: `${hrid}_b`, itemHrid: BLADE });
            world.recipes.at(-1).action = { inputItems: [{ itemHrid: hrid, count: 1 }] };
            world.profits[`${hrid}_b`] = profitOf(`${hrid}_b`, [line(hrid, 1, 1)]);
            price(`${hrid}:0`, 10);
        }
        world.onProfit = () => new Promise((resolve) => setTimeout(resolve, 1500));
        const tiles = [tile(ORE), tile(ROCK), tile(BAR)];
        world.inventory.push(stack(BAR, 5));
        grid(...tiles);
        dots.initialize();
        for (let i = 0; i < 100; i++) {
            move();
            await vi.advanceTimersByTimeAsync(1000);
        }
        expect(tiles.map(colorOf)).toEqual([ORANGE, ORANGE, ORANGE]);
        // Three recipes, reworked about once per gap, not once per move
        expect(world.profitCalls.length).toBeLessThanOrEqual(15);
    });

    test('the last move gets a sweep even with the inventory closed when the gap ends', async () => {
        await started();
        move();
        document.body.textContent = '';
        await vi.advanceTimersByTimeAsync(60_000);
        const fresh = tile(ORE);
        grid(fresh);
        world.providers.get('transmute-dots')(fresh);
        await settle();
        expect(world.profitCalls.length).toBe(2);
    });

    test.each([
        ['cleanup', async () => dots.cleanup()],
        ['the setting going off', () => set('inventory_craftDots', false)],
        ['a character switch', async () => fire('character_switching')],
    ])('no timer is left after %s', async (_name, stop) => {
        await started();
        move();
        await settle();
        expect(vi.getTimerCount()).toBe(1);
        await stop();
        await settle();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('the units a fractional craft is said to use', () => {
    // Artisan: one craft takes 0.887 ore on average
    const thinCraft = () => {
        world.recipes[0].action.inputItems = [{ itemHrid: ORE, count: 1 }];
        world.profits[BLADE_ACTION] = profitOf(BLADE_ACTION, [line(ORE, 0.887, 120, { baseAmount: 1 })]);
    };

    test.each([
        [1, /Your 1: \+[\d.K]+ over selling them$/m],
        [490, /Your 490: \+[\d.K]+ over selling (them|the 489 used)$/m],
    ])('a stack of %d never reads as 0 used', async (held, text) => {
        thinCraft();
        world.inventory = [stack(ORE, held)];
        const ore = tile(ORE);
        await start(ore);
        expect(dotOf(ore).title).toMatch(text);
        expect(dotOf(ore).title).not.toContain('the 0 used');
    });
});

describe('a sale at the asking price needs real buyers', () => {
    const MUTATION = '/items/mutation_orb';
    const EXCHANGE = '/items/exchange_orb';
    const REFORGING = '/items/reforging_orb';
    const RUNE = '/items/change_rune';
    const GRAY = '#888888';
    const action = (hrid) => `/actions/crafting/${hrid.slice('/items/'.length)}`;
    const board = (key, ask, bid) => {
        if (ask === null) delete world.asks[key];
        else world.asks[key] = ask;
        if (bid === null) delete world.bids[key];
        else world.bids[key] = bid;
    };
    /** One rune a craft, each product with its own book: [hrid, name, ask, best buy offer] */
    const products = (...list) => {
        world.gameData.itemDetailMap = { [RUNE]: { name: 'Change Rune', isTradable: true } };
        world.recipes = [];
        world.profits = {};
        world.asks = {};
        world.bids = {};
        board(`${RUNE}:0`, 1_000_000, 900_000);
        for (const [hrid, name, ask, bid] of list) {
            world.gameData.itemDetailMap[hrid] = { name, isTradable: true };
            board(`${hrid}:0`, ask, bid);
            world.recipes.push({
                actionHrid: action(hrid),
                itemHrid: hrid,
                skill: { skillHrid: '/skills/crafting' },
                action: { inputItems: [{ itemHrid: RUNE, count: 1 }] },
            });
            world.profits[action(hrid)] = profitOf(action(hrid), [line(RUNE, 1, 1_000_000)]);
        }
        world.inventory = [stack(RUNE, 1)];
    };
    const mutation = [MUTATION, 'Mutation Orb', 380_800_000, 5_260_000];
    const exchange = [EXCHANGE, 'Exchange Orb', 332_400_000, 100_400_000];
    const reforging = [REFORGING, 'Reforging Orb', 93_600_000, 70_250_000];

    const hover = async () => {
        world.settings.itemTooltip_alchemyInsteadOfSelling = true;
        world.settings.itemTooltip_craftInsteadOfSelling = true;
        const el = document.createElement('div');
        el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__a"></div>';
        el.dataset.pricesProcessedItem = 'Change Rune';
        document.body.appendChild(el);
        const drawn = tooltipPrices.injectCraftInsteadOfSellingDisplay(el, RUNE, 'Change Rune');
        await settle();
        await drawn;
        const lines = [...el.querySelectorAll('.mwi-craft-instead-lines > div')];
        el.remove();
        return lines.map((row) => ({ text: row.textContent, color: row.style.color, title: row.title }));
    };

    test('the three orbs: only the one buyers pay 75% of lights the dot', async () => {
        products(mutation, exchange, reforging);
        const rune = tile(RUNE);
        await start(rune);
        expect(colorOf(rune)).toBe(ORANGE);
        expect(dotOf(rune).title).toMatch(/^Craft into Reforging Orb: /);
        expect(dotOf(rune).title).not.toContain('Mutation');

        const lines = await hover();
        expect(lines.map((l) => l.text)).toEqual([
            expect.stringMatching(/^• Craft Reforging Orb: \+[\d.]+M\/unit \(/),
            expect.stringMatching(/^• Craft Mutation Orb: \+[\d.]+M, buyers pay 5\.3M$/),
            expect.stringMatching(/^• Craft Exchange Orb: \+[\d.]+M, buyers pay 100\.4M$/),
        ]);
        expect(lines[0].color).not.toBe(GRAY);
        expect(lines.slice(1).map((l) => l.color)).toEqual([GRAY, GRAY]);
        expect(lines[1].title).toContain('under 70% of the asking price');
        expect(lines[1].title).toMatch(/\+[\d.]+M\/unit at the asking price, buyers pay 5\.26M per item$/);
    });

    test('the Change Rune case: both routes unbacked, no dot, both still listed', async () => {
        products(mutation, exchange);
        const rune = tile(RUNE);
        await start(rune);
        expect(dotOf(rune)).toBeNull();
        expect((await hover()).map((l) => l.color)).toEqual([GRAY, GRAY]);
    });

    test('three levels of one recipe: an unbacked +5 above them drops neither backed one', async () => {
        products([MUTATION, 'Mutation Orb', 100_000_000, 90_000_000]);
        world.gameData.itemDetailMap[MUTATION].enhancementCosts = [{ itemHrid: RUNE, count: 1 }];
        board(`${MUTATION}:5`, 900_000_000, 5_000_000);
        board(`${MUTATION}:7`, 200_000_000, 160_000_000);
        for (const level of [5, 7]) world.enhance[`${MUTATION}:${level}`] = { cost: 200, seconds: 60, xp: 1 };
        const rune = tile(RUNE);
        await start(rune);
        // Per hour the one-second craft wins the dot; the unbacked +5 is nowhere on it
        expect(dotOf(rune).title).toMatch(/^Craft into Mutation Orb: /);
        expect(dotOf(rune).title).not.toContain('+5');
        const lines = await hover();
        expect(lines.map((l) => l.text.split(':')[0])).toEqual([
            '• Craft Mutation Orb +7',
            '• Craft Mutation Orb',
            '• Craft Mutation Orb +5',
        ]);
        expect(lines.map((l) => l.color === GRAY)).toEqual([false, false, true]);
    });

    test('unbacked lines take what the backed ones leave of the three, and the best one is always kept', async () => {
        const spare = ['/items/spare', 'Spare Orb', 90_000_000, 80_000_000];
        const third = ['/items/third', 'Third Orb', 80_000_000, 70_000_000];
        products(mutation, exchange, reforging, spare, third);
        expect((await hover()).map((l) => l.text.split(':')[0])).toEqual([
            '• Craft Reforging Orb',
            '• Craft Spare Orb',
            '• Craft Third Orb',
            '• Craft Mutation Orb',
        ]);
    });

    test.each([
        ['exactly 70%', 100_000_000, 70_000_000, true],
        ['one coin under 70%', 100_000_000, 69_999_999, false],
        ['no buy offer', 100_000_000, null, false],
    ])('%s', async (_name, ask, bid, backed) => {
        products([MUTATION, 'Mutation Orb', ask, bid]);
        const rune = tile(RUNE);
        await start(rune);
        expect(Boolean(dotOf(rune))).toBe(backed);
        const [row] = await hover();
        expect(row.color === GRAY).toBe(!backed);
        if (bid === null) {
            expect(row.text).toMatch(/^• Craft Mutation Orb: \+[\d.]+M, no buy offers$/);
            expect(row.title).toMatch(/at the asking price, no buy offers$/);
        }
    });

    test('no sell offer: no route when selling by listing, a backed one when selling into buy offers', async () => {
        products([MUTATION, 'Mutation Orb', null, 80_000_000]);
        const rune = tile(RUNE);
        await start(rune);
        expect(dotOf(rune)).toBeNull();
        expect(await hover()).toEqual([]);
        world.mode = 'conservative';
        await priceUpdate();
        expect(colorOf(rune)).toBe(ORANGE);
    });

    test.each([
        ['conservative', true],
        ['patientBuy', true],
        ['hybrid', false],
        ['optimistic', false],
    ])('%s pricing on a wide book: dot %s', async (mode, lit) => {
        world.mode = mode;
        products(mutation);
        const rune = tile(RUNE);
        await start(rune);
        expect(Boolean(dotOf(rune))).toBe(lit);
        expect((await hover())[0].color === GRAY).toBe(!lit);
    });

    test('instant sell prices from the buy offer, so a wide book is backed', async () => {
        world.mode = 'conservative';
        products(mutation);
        const rune = tile(RUNE);
        await start(rune);
        expect(colorOf(rune)).toBe(ORANGE);
        const [row] = await hover();
        expect(row.color).not.toBe(GRAY);
        expect(row.text).not.toContain('buyers');
    });

    test('a buy offer that moves across the line moves the dot and the tooltip with it', async () => {
        products([MUTATION, 'Mutation Orb', 100_000_000, 69_000_000]);
        const rune = tile(RUNE);
        await start(rune);
        expect(dotOf(rune)).toBeNull();
        expect((await hover())[0].color).toBe(GRAY);

        board(`${MUTATION}:0`, 100_000_000, 71_000_000);
        await priceUpdate();
        expect(colorOf(rune)).toBe(ORANGE);
        expect((await hover())[0].color).not.toBe(GRAY);

        board(`${MUTATION}:0`, 100_000_000, 69_000_000);
        await priceUpdate();
        expect(dotOf(rune)).toBeNull();
        expect((await hover())[0].color).toBe(GRAY);
    });

    test('Iron Cow: no dot and no line', async () => {
        world.ironCow = true;
        products(reforging);
        const rune = tile(RUNE);
        await start(rune);
        expect(dotOf(rune)).toBeNull();
        expect(await hover()).toEqual([]);
    });

    test('+5 is judged by its own book, and an unbacked +0 does not hide a backed +5', async () => {
        products([MUTATION, 'Mutation Orb', 380_800_000, 5_260_000]);
        world.gameData.itemDetailMap[MUTATION].enhancementCosts = [{ itemHrid: RUNE, count: 1 }];
        board(`${MUTATION}:5`, 100_000_000, 80_000_000);
        world.enhance[`${MUTATION}:5`] = { cost: 200, seconds: 60, xp: 1, xpKnown: true };
        const rune = tile(RUNE);
        await start(rune);
        expect(buyerBacking(MUTATION, 0).backed).toBe(false);
        expect(buyerBacking(MUTATION, 5).backed).toBe(true);
        expect(dotOf(rune).title).toMatch(/^Craft into Mutation Orb, enhance to \+5: /);
        expect((await hover()).map((l) => l.text.split(':')[0])).toEqual([
            '• Craft Mutation Orb +5',
            '• Craft Mutation Orb',
        ]);
    });

    test('enhancing the held copy needs buyers at that level too', async () => {
        board(`${SWORD}:5`, 5000, 100);
        const sword = tile(SWORD);
        await start(sword);
        expect(dotOf(sword)).toBeNull();
    });

    test('an unbacked route never outranks alchemy or colors the dot', async () => {
        products(mutation);
        world.settings.inventory_transmuteDots = true;
        world.alchemy[RUNE] = 10;
        const rune = tile(RUNE);
        await start(rune);
        expect(colorsOf(rune)).toEqual([TEAL]);
        expect(dotOf(rune).title).not.toContain('Craft');
    });
});
