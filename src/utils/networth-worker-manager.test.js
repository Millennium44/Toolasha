import vm from 'node:vm';
import { describe, expect, test, vi } from 'vitest';

const pool = vi.hoisted(() => ({ script: null }));
const shop = vi.hoisted(() => ({ costs: {} }));
// What the main thread's shared input rule reads: this suite has no market feed, so the price map
// each test hands the batch stands in for the book, and the recipes for the craft-cost walk
const yielded = vi.hoisted(() => ({ count: 0, onYield: null, pools: [] }));
// baseOverride: a base the shared rule prices apart from its guarded price (the crafting-cost choice)
const ctx = vi.hoisted(() => ({
    priceMap: {},
    recipes: {},
    assumedBases: new Set(),
    capeBase: 0,
    capes: new Set(),
    baseOverride: {},
    heldReads: [],
}));
// The player's Artisan bonus per action type, and every task the pool was handed
const artisan = vi.hoisted(() => ({ byType: {}, asked: [], tasks: [] }));

// The manager reads the bonus on the main thread; this suite has no tea-parser feed behind it
vi.mock('./artisan-bonus.js', () => ({
    getArtisanBonus: (type) => {
        artisan.asked.push(type);
        return artisan.byType[type] ?? 0;
    },
}));

// The shop's coin price is read off the game data, which this suite has none of
vi.mock('./game-lookups.js', () => ({ getShopCoinCost: (hrid) => shop.costs[hrid] || 0 }));

vi.mock('./yield-to-browser.js', () => ({
    yieldToBrowser: async () => {
        yielded.count++;
        yielded.onYield?.();
    },
}));

// The cape setting's value and which items are untradable capes, as the main thread reads them
vi.mock('./untradable-cape.js', () => ({
    isUntradableCape: (hrid) => ctx.capes.has(hrid),
    isRefinedCape: (hrid) => hrid.endsWith('_refined'),
    getCapeBaseValue: () => ctx.capeBase,
    // The rule the main thread's bill uses; this suite prices capes through the base value alone
    baseCapeIsPlainZero: () => false,
}));

// The shared enhancement input rule, emulated over the test's own price map: the main thread resolves
// every input with it and ships the figures to the worker, which is what these cases exercise
vi.mock('./enhancement-input-pricing.js', async () => {
    const { applyInflationGuard } = await import('./enhancement-pricing.js');
    const { absurdAsksHeld } = await import('./market-values.js');
    const sides = (hrid) => {
        const positive = (value) => (value > 0 ? value : 0);
        const ask = positive(ctx.priceMap[hrid + ':0_ask'] ?? ctx.priceMap[hrid + ':0']);
        const bid = positive(ctx.priceMap[hrid + ':0_bid']);
        return { ask, bid };
    };
    const craftCost = (hrid) => {
        for (const recipe of Object.values(ctx.recipes)) {
            const out = (recipe.outputItems || []).find((o) => o.itemHrid === hrid);
            if (!out) continue;
            let total = 0;
            for (const input of recipe.inputItems || []) {
                const { ask, bid } = sides(input.itemHrid);
                total += (ask || bid) * input.count;
            }
            return total / (out.count || 1);
        }
        return 0;
    };
    const answer = (price) => ({ price: price > 0 ? price : null, unpriced: !(price > 0), estimated: false });
    const guarded = (hrid) => answer(applyInflationGuard({ ...sides(hrid), productionCost: craftCost(hrid) }));
    return {
        priceMaterial: (hrid) => {
            ctx.heldReads.push(absurdAsksHeld());
            if (hrid.startsWith('/items/trainee_')) return answer(250_000);
            if (hrid === '/items/coin') return answer(1);
            const { ask, bid } = sides(hrid);
            return answer(ask || bid || craftCost(hrid));
        },
        priceGuarded: guarded,
        // An untradable cape's base the main thread values by assumption: unpriced, but marked
        priceBase: (hrid) => {
            if (ctx.assumedBases.has(hrid)) {
                return { price: null, unpriced: true, estimated: false, partial: true, assumed: true };
            }
            if (hrid in ctx.baseOverride) return { ...answer(ctx.baseOverride[hrid]), crafted: true };
            return guarded(hrid);
        },
    };
});

// The pool runs the real worker script in a vm sandbox instead of a Web Worker, so the test
// drives the exact text the browser would ship.
vi.mock('./worker-pool.js', () => {
    class FakePool {
        constructor(blob) {
            this.blob = blob;
            this.live = false;
            yielded.pools.push(this);
        }
        async initialize() {
            this.live = true;
            pool.script = await this.blob.text();
        }
        getStats() {
            return { poolSize: 1, busyWorkers: 0, queuedTasks: 0 };
        }
        async executeAll(tasks) {
            // As the real pool: a terminated one rebuilds its workers on the next batch
            if (!this.live) await this.initialize();
            artisan.tasks.push(...tasks);
            return tasks.map((task) => {
                const posted = [];
                const sandbox = { self: { postMessage: (message) => posted.push(message) }, console };
                vm.runInNewContext(pool.script, sandbox);
                sandbox.self.onmessage({ data: { taskId: 1, data: task } });
                const message = posted[0];
                if (message.error) throw new Error(message.error);
                return message.result;
            });
        }
        terminate() {
            this.live = false;
        }
    }
    return { default: FakePool, createIdlePoolReaper: () => ({ touch() {}, cancel() {} }) };
});

const { calculateItemValueBatch, terminateItemValueWorkerPool } = await import('./networth-worker-manager.js');

/** calculateItemValueBatch, with the shared rule's fake book pointed at this call's price map */
async function runBatch(items, priceMap, configOptions, gameData) {
    ctx.priceMap = priceMap;
    ctx.recipes = gameData.actionDetailMap || {};
    return calculateItemValueBatch(items, priceMap, configOptions, gameData);
}

const ITEM = '/items/sword';
const itemDetailMap = {
    [ITEM]: {
        itemLevel: 10,
        enhancementCosts: [{ itemHrid: '/items/coin', count: 1000 }],
        protectionItemHrids: [],
    },
};

async function valueWith(enhancementParams) {
    const [value] = await runBatch(
        [{ itemHrid: ITEM, enhancementLevel: 8, count: 1 }],
        { [`${ITEM}:0`]: 1000, [`${ITEM}:0_ask`]: 1000, [`${ITEM}:0_bid`]: 1000 },
        { useHighEnhancementCost: false, minLevel: 99, enhancementParams },
        { itemDetailMap, actionDetailMap: {} }
    );
    return value;
}

describe('networth enhancement cost under Blessed Tea', () => {
    const bench = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0.5, guzzlingBonus: 1 };

    test('the nested teas.blessed shape that getEnhancingParams() returns is costed with Blessed', async () => {
        const without = await valueWith({ ...bench, teas: { blessed: false } });
        const nested = await valueWith({ ...bench, teas: { blessed: true } });
        const flat = await valueWith({ ...bench, blessedTea: true });

        terminateItemValueWorkerPool();
        expect(nested).toBeLessThan(without);
        expect(nested).toBeCloseTo(flat, 6);
    });
});

describe('networth enhancement cost with Conservation', () => {
    const bench = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1, teas: { blessed: false } };

    test('a worn Conservation keeps protections out of the bill, so the piece costs less', async () => {
        const plain = await valueWith(bench);
        const none = await valueWith({ ...bench, conservation: 0 });
        const kept = await valueWith({ ...bench, conservation: 0.2 });
        const keptAll = await valueWith({ ...bench, conservation: 1 });

        terminateItemValueWorkerPool();
        expect(none).toBe(plain);
        expect(kept).toBeLessThan(plain);
        expect(keptAll).toBeLessThan(kept);
    });
});

describe('networth enhancement materials with no market quote', () => {
    const MAT = '/items/rare_mat';
    const params = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 };
    const prices = { [`${ITEM}:0`]: 1000, [`${ITEM}:0_ask`]: 1000, [`${ITEM}:0_bid`]: 1000 };

    const value = async (materials, actionDetailMap, priceMap = prices) => {
        const [v] = await runBatch(
            [{ itemHrid: ITEM, enhancementLevel: 5, count: 1 }],
            priceMap,
            { useHighEnhancementCost: false, minLevel: 99, enhancementParams: params },
            {
                itemDetailMap: {
                    [ITEM]: { itemLevel: 10, enhancementCosts: materials, protectionItemHrids: [] },
                    [MAT]: { name: 'Rare Mat', sellPrice: 50_000 },
                    '/items/ore': { name: 'Ore' },
                },
                actionDetailMap,
            }
        );
        return v;
    };

    test('makes the path unavailable (base price), not booked at its vendor price', async () => {
        const unpriced = await value([{ itemHrid: MAT, count: 10 }], {});
        const vendorPriced = await value([{ itemHrid: '/items/coin', count: 10 * 50_000 }], {});

        expect(unpriced).toBe(1000);
        expect(unpriced).toBeLessThan(vendorPriced);
    });

    test('a partial bill is not the value: coins priced, one material unpriced falls back to base', async () => {
        const partial = await value(
            [
                { itemHrid: '/items/coin', count: 5000 },
                { itemHrid: MAT, count: 10 },
            ],
            {}
        );
        const coinsOnly = await value([{ itemHrid: '/items/coin', count: 5000 }], {});

        expect(partial).toBe(1000);
        expect(coinsOnly).toBeGreaterThan(1000);
    });

    test('a trainee charm stays priced', async () => {
        const v = await value([{ itemHrid: '/items/trainee_charm', count: 1 }], {});
        expect(v).toBeGreaterThan(1000);
    });

    test('a craftable but unlisted material is costed from its recipe', async () => {
        const recipe = {
            '/actions/make_mat': {
                inputItems: [{ itemHrid: '/items/ore', count: 2 }],
                outputItems: [{ itemHrid: MAT, count: 1 }],
            },
        };
        const crafted = await value([{ itemHrid: MAT, count: 10 }], recipe, { ...prices, '/items/ore:0': 400 });
        const without = await value([], recipe, { ...prices, '/items/ore:0': 400 });

        expect(crafted).toBeGreaterThan(without);
    });

    test('a -1 quote on both sides is not a negative cost', async () => {
        const priceMap = { ...prices, [`${MAT}:0_ask`]: -1, [`${MAT}:0_bid`]: -1 };
        const quoted = await value([{ itemHrid: MAT, count: 10 }], {}, priceMap);

        expect(quoted).toBe(1000);
    });
});

describe('resolving the shipped input prices', () => {
    test('reads them with absurd asks held, and drops the scope afterwards', async () => {
        const marketValues = await import('./market-values.js');
        marketValues.adoptStoredRangeState(true, Date.now());
        ctx.heldReads.length = 0;

        await valueWith({ enhancingLevel: 10, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 });

        expect(ctx.heldReads.length).toBeGreaterThan(0);
        expect(ctx.heldReads.every(Boolean)).toBe(true);
        expect(marketValues.absurdAsksHeld()).toBe(false);
        marketValues.adoptStoredRangeState(false, Date.now() + 1);
    });

    test('hands the browser a frame while it works through a long batch', async () => {
        yielded.count = 0;
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 20));
        try {
            const hrids = ['/items/a', '/items/b', '/items/c', '/items/d'];
            const itemDetailMap = Object.fromEntries(
                hrids.map((hrid) => [hrid, { itemLevel: 10, enhancementCosts: [], protectionItemHrids: [] }])
            );
            await runBatch(
                hrids.map((itemHrid) => ({ itemHrid, enhancementLevel: 5, count: 1 })),
                {},
                { useHighEnhancementCost: false, minLevel: 99, enhancementParams: {} },
                { itemDetailMap, actionDetailMap: {} }
            );
        } finally {
            clock.mockRestore();
        }
        expect(yielded.count).toBeGreaterThan(0);
    });
});

describe('a teardown while the input prices are being resolved', () => {
    test('leaves no workers running that nothing can terminate', async () => {
        terminateItemValueWorkerPool();
        yielded.pools.length = 0;
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 20));
        // The feature is turned off (or the character switched) during a yield
        yielded.onYield = () => terminateItemValueWorkerPool();
        try {
            await runBatch(
                [{ itemHrid: ITEM, enhancementLevel: 8, count: 1 }],
                { [`${ITEM}:0`]: 1000, [`${ITEM}:0_ask`]: 1000, [`${ITEM}:0_bid`]: 1000 },
                {
                    useHighEnhancementCost: false,
                    minLevel: 99,
                    enhancementParams: { enhancingLevel: 60, toolBonus: 0 },
                },
                { itemDetailMap, actionDetailMap: {} }
            );
        } finally {
            yielded.onYield = null;
            clock.mockRestore();
        }
        terminateItemValueWorkerPool();
        expect(yielded.pools.filter((made) => made.live)).toHaveLength(0);
    });
});

describe('the worker with nothing shipped', () => {
    test('a trainee charm still costs the shop price, not nothing', async () => {
        // Run any batch so the worker source is captured, then hand the worker a task that carries no
        // inputPrices at all (an older caller, a test): it must fall back to the shop constant
        const params = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 };
        const priceMap = { [`${ITEM}:0`]: 1000, [`${ITEM}:0_ask`]: 1000, [`${ITEM}:0_bid`]: 1000 };
        await runBatch(
            [{ itemHrid: ITEM, enhancementLevel: 5, count: 1 }],
            priceMap,
            { useHighEnhancementCost: false, minLevel: 99, enhancementParams: params },
            {
                itemDetailMap: { [ITEM]: { itemLevel: 10, enhancementCosts: [], protectionItemHrids: [] } },
                actionDetailMap: {},
            }
        );

        const posted = [];
        const sandbox = { self: { postMessage: (message) => posted.push(message) }, console };
        vm.runInNewContext(pool.script, sandbox);
        sandbox.self.onmessage({
            data: {
                taskId: 1,
                data: {
                    action: 'calculateBatch',
                    params: {
                        items: [
                            {
                                itemIndex: 0,
                                item: { itemHrid: ITEM, enhancementLevel: 5, count: 1 },
                                itemDetails: {
                                    itemLevel: 10,
                                    enhancementCosts: [{ itemHrid: '/items/trainee_charm', count: 1 }],
                                    protectionItemHrids: [],
                                },
                            },
                        ],
                        priceMap,
                        recipes: {},
                        shopCosts: {},
                        useHighEnhancementCost: false,
                        minLevel: 99,
                        enhancementParams: params,
                    },
                },
            },
        });

        expect(posted[0].error).toBeUndefined();
        // At least one attempt at 250,000 on top of the 1,000 base
        expect(posted[0].result[0].value).toBeGreaterThan(250_000);
    });
});

describe('a copy of the item used as protection is priced as its base', () => {
    const market = (price) => ({ [`${ITEM}:0`]: price, [`${ITEM}:0_ask`]: price, [`${ITEM}:0_bid`]: price });
    const level8 = async (priceMap) => {
        const [v] = await runBatch(
            [{ itemHrid: ITEM, enhancementLevel: 8, count: 1 }],
            priceMap,
            {
                useHighEnhancementCost: false,
                minLevel: 99,
                enhancementParams: { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 },
            },
            { itemDetailMap, actionDetailMap: {} }
        );
        return v;
    };

    test('a base crafted below market prices the protection copies at the crafted price too', async () => {
        // The main thread prices the self copy with priceBase (the crafting-cost choice); the worker
        // must not price it at the guarded market price while the base itself is crafted
        ctx.baseOverride = { [ITEM]: 100 };
        try {
            const crafted = await level8(market(1000));
            ctx.baseOverride = {};
            const atHundred = await level8(market(100));
            expect(crafted).toBeCloseTo(atHundred, 6);
            expect(crafted).toBeLessThan(await level8(market(1000)));
        } finally {
            ctx.baseOverride = {};
        }
    });
});

describe('networth enhancement path parity with the main thread', () => {
    const MAT = '/items/rare_mat';
    const MIRROR = '/items/philosophers_mirror';
    const params = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 };
    const base = { [`${ITEM}:0`]: 1000, [`${ITEM}:0_ask`]: 1000, [`${ITEM}:0_bid`]: 1000 };

    const value = async (materials, priceMap, level = 5, shopCosts = {}) => {
        shop.costs = shopCosts;
        const [v] = await runBatch(
            [{ itemHrid: ITEM, enhancementLevel: level, count: 1 }],
            priceMap,
            { useHighEnhancementCost: false, minLevel: 99, enhancementParams: params },
            {
                itemDetailMap: {
                    [ITEM]: { itemLevel: 10, enhancementCosts: materials, protectionItemHrids: [] },
                    [MAT]: { name: 'Rare Mat' },
                },
                actionDetailMap: {},
            }
        );
        return v;
    };

    test('a material quoted on the bid side only is priced at it, as the main thread prices it', async () => {
        // The order book answers a missing side with null, and null < 0 is false: the old
        // cross-fill never fired, the material read unpriced and the whole path fell back to base
        const materials = [{ itemHrid: MAT, count: 10 }];
        const bidOnly = await value(materials, { ...base, [`${MAT}:0_ask`]: null, [`${MAT}:0_bid`]: 300 });
        const twoSided = await value(materials, { ...base, [`${MAT}:0_ask`]: 300, [`${MAT}:0_bid`]: 300 });
        const askOnly = await value(materials, { ...base, [`${MAT}:0_ask`]: 300, [`${MAT}:0_bid`]: null });

        expect(twoSided).toBeGreaterThan(1000);
        expect(bidOnly).toBeCloseTo(twoSided, 6);
        expect(askOnly).toBeCloseTo(twoSided, 6);
    });

    test('the mirror is priced as the tooltip prices it, not at the pricing-mode price', async () => {
        // A wide spread: the realistic rule takes the bid (nothing crafts a mirror here), while the
        // pricing-mode key holds the ask. A mirror at the bid is far cheaper, and the +12 path uses it.
        const coins = [{ itemHrid: '/items/coin', count: 1000 }];
        const spread = {
            ...base,
            [`${MIRROR}:0`]: 5_000_000,
            [`${MIRROR}:0_ask`]: 5_000_000,
            [`${MIRROR}:0_bid`]: 10,
        };
        const atBid = { ...base, [`${MIRROR}:0`]: 10, [`${MIRROR}:0_ask`]: 10, [`${MIRROR}:0_bid`]: 10 };
        const atAsk = {
            ...base,
            [`${MIRROR}:0`]: 5_000_000,
            [`${MIRROR}:0_ask`]: 5_000_000,
            [`${MIRROR}:0_bid`]: 5_000_000,
        };

        const quoted = await value(coins, spread, 12);
        expect(quoted).toBeCloseTo(await value(coins, atBid, 12), 6);
        expect(quoted).toBeLessThan(await value(coins, atAsk, 12));
    });

    test('a shop-sold piece with no market quote is worth its shop price, not 0', async () => {
        const coins = [{ itemHrid: '/items/coin', count: 1000 }];
        const noQuote = {};

        expect(await value(coins, noQuote, 5)).toBe(0);
        expect(await value(coins, noQuote, 5, { [ITEM]: 7000 })).toBe(7000);
    });
});

describe('networth production-cost fallback uses the real Artisan bonus', () => {
    const PLANK = '/items/plank';
    const SMITH = '/items/anvil';
    const gameData = {
        itemDetailMap: {},
        actionDetailMap: {
            '/actions/saw': {
                type: '/action_types/woodcutting_craft',
                outputItems: [{ itemHrid: PLANK, count: 1 }],
                inputItems: [{ itemHrid: '/items/log', count: 4 }],
            },
            '/actions/forge': {
                type: '/action_types/forging',
                outputItems: [{ itemHrid: SMITH, count: 1 }],
                inputItems: [{ itemHrid: '/items/log', count: 4 }],
            },
        },
    };
    const priceMap = { '/items/log:0': 10, '/items/log:0_ask': 10, '/items/log:0_bid': 10 };
    const value = async (hrid) => {
        const [v] = await runBatch(
            [{ itemHrid: hrid, enhancementLevel: 0, count: 1 }],
            priceMap,
            { useHighEnhancementCost: false, minLevel: 99, enhancementParams: {} },
            gameData
        );
        terminateItemValueWorkerPool();
        return v;
    };

    test('no Artisan is a factor of 1, not 0.9', async () => {
        artisan.byType = {};
        expect(await value(PLANK)).toBeCloseTo(40, 9);
    });

    test('a known bonus is applied, per the recipe own skill, and rides the payload', async () => {
        artisan.byType = { '/action_types/woodcutting_craft': 0.25, '/action_types/forging': 0.1 };
        artisan.tasks = [];
        expect(await value(PLANK)).toBeCloseTo(30, 9); // 4 x 10 x (1 - 0.25)
        const shipped = artisan.tasks[0].params.recipes[PLANK];
        expect(shipped.artisanBonus).toBe(0.25);
        expect(await value(SMITH)).toBeCloseTo(36, 9); // the forging tea, not the woodcutting one
    });

    test('a tea change shows in the next batch: the bonus is read per batch, never memoized', async () => {
        artisan.byType = { '/action_types/woodcutting_craft': 0.2 };
        const withTea = await value(PLANK);
        artisan.byType = {};
        const without = await value(PLANK);
        expect(withTea).toBeCloseTo(32, 9);
        expect(without).toBeCloseTo(40, 9);
    });
});

describe('networth enhancement cost of an untradable cape whose base is an assumption', () => {
    const CAPE = '/items/gatherer_cape';
    const params = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 };
    const gameData = {
        itemDetailMap: {
            [CAPE]: {
                itemLevel: 10,
                enhancementCosts: [{ itemHrid: '/items/coin', count: 5000 }],
                protectionItemHrids: [],
            },
        },
        actionDetailMap: {},
    };

    async function cost() {
        ctx.priceMap = {};
        ctx.recipes = {};
        const partial = new Set();
        const [value] = await calculateItemValueBatch(
            [{ itemHrid: CAPE, enhancementLevel: 5, count: 1 }],
            {},
            { useHighEnhancementCost: false, minLevel: 99, enhancementParams: params },
            gameData,
            partial
        );
        terminateItemValueWorkerPool();
        return { value, partial: partial.has(0) };
    }

    test('a base the main thread marks assumed lets the run stand: its materials, flagged partial', async () => {
        ctx.assumedBases = new Set([CAPE]);
        const result = await cost();

        expect(result.value).toBeGreaterThan(0);
        expect(result.partial).toBe(true);
    });

    test('a refined cape eats plain capes at the assumed 0, not at its own refinement bill', async () => {
        const REFINED = `${CAPE}_refined`;
        const MIRROR = '/items/philosophers_mirror';
        const details = {
            ...gameData.itemDetailMap[CAPE],
            enhancementCosts: [{ itemHrid: '/items/coin', count: 1e6 }],
        };
        const priceMap = {};
        for (const [hrid, price] of [
            [REFINED, 400_000],
            [MIRROR, 2000],
        ]) {
            for (const key of [':0', ':0_ask', ':0_bid']) priceMap[hrid + key] = price;
        }
        ctx.assumedBases = new Set([CAPE]);
        ctx.recipes = {};
        ctx.priceMap = priceMap;
        const [refined, plain] = await calculateItemValueBatch(
            [
                { itemHrid: REFINED, enhancementLevel: 8, count: 1 },
                { itemHrid: CAPE, enhancementLevel: 8, count: 1 },
            ],
            priceMap,
            { useHighEnhancementCost: true, minLevel: 1, enhancementParams: params },
            { itemDetailMap: { [CAPE]: details, [REFINED]: details }, actionDetailMap: {} }
        );
        terminateItemValueWorkerPool();
        // Same climb, same mirrors, same copies: only the refined +0 it starts from separates them
        expect(refined - plain).toBeCloseTo(400_000, 3);
    });

    test('an ordinary unpriced base is still not a value', async () => {
        ctx.assumedBases = new Set();
        const result = await cost();

        expect(result.value).toBe(0);
    });
});

describe('a +13 and up piece whose cost cannot be built falls back on its own level price', () => {
    const params = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 };
    const gameData = {
        itemDetailMap: {
            '/items/sword': {
                itemLevel: 10,
                enhancementCosts: [{ itemHrid: '/items/rare_mat', count: 2 }],
                protectionItemHrids: [],
            },
            '/items/rare_mat': { name: 'Rare Mat' },
        },
        actionDetailMap: {},
    };
    const run = async (levelKeys, levelPrices) => {
        ctx.priceMap = { '/items/sword:0': 1000, '/items/sword:0_ask': 1000, '/items/sword:0_bid': 900, ...levelKeys };
        ctx.recipes = {};
        const partial = new Set();
        const [value] = await calculateItemValueBatch(
            [{ itemHrid: '/items/sword', enhancementLevel: 14, count: 2 }],
            ctx.priceMap,
            { useHighEnhancementCost: true, minLevel: 13, enhancementParams: params, levelPrices },
            gameData,
            partial
        );
        terminateItemValueWorkerPool();
        return { value, partial: partial.has(0) };
    };

    test('from the price map, and a whole price', async () => {
        expect(await run({ '/items/sword:14': 8000 })).toEqual({ value: 16000, partial: false });
    });

    test('from the caller when the price map has no key for the level', async () => {
        expect(await run({}, { '/items/sword:14': 7000 })).toEqual({ value: 14000, partial: false });
    });

    test('a level nothing prices still takes the +0 price as a floor', async () => {
        expect(await run({}, {})).toEqual({ value: 2000, partial: true });
    });
});

describe('an untradable cape whose path fails falls back as the main thread does', () => {
    const CAPE = '/items/gatherer_cape';
    const params = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 };
    // A material nobody can price: the path is a partial bill, so the fallback decides the value
    const gameData = {
        itemDetailMap: {
            [CAPE]: {
                itemLevel: 10,
                enhancementCosts: [{ itemHrid: '/items/rare_mat', count: 2 }],
                protectionItemHrids: [],
            },
            '/items/rare_mat': { name: 'Rare Mat' },
        },
        actionDetailMap: {},
    };

    async function fallback() {
        ctx.priceMap = {};
        ctx.recipes = {};
        ctx.capes = new Set([CAPE]);
        const partial = new Set();
        const [value] = await calculateItemValueBatch(
            [{ itemHrid: CAPE, enhancementLevel: 5, count: 1 }],
            {},
            { useHighEnhancementCost: false, minLevel: 99, enhancementParams: params },
            gameData,
            partial
        );
        terminateItemValueWorkerPool();
        return { value, partial: partial.has(0) };
    }

    test('on the mirror setting the cape is worth the mirror, not a silent 0', async () => {
        ctx.capeBase = 750_000;
        expect(await fallback()).toEqual({ value: 750_000, partial: false });
    });

    test('a refined cape takes the whole shipped bill, not the worker refinement-only walk', async () => {
        const REFINED = '/items/gatherer_cape_refined';
        const refinedData = {
            itemDetailMap: {
                [REFINED]: {
                    itemLevel: 10,
                    enhancementCosts: [{ itemHrid: '/items/rare_mat', count: 2 }],
                    protectionItemHrids: [],
                },
                '/items/rare_mat': { name: 'Rare Mat' },
                '/items/shard': { name: 'Shard' },
            },
            // The worker's own walk prices the refinement alone: 10 shards at 100 = 1,000
            actionDetailMap: {
                '/actions/refine': {
                    type: '/action_types/alchemy',
                    outputItems: [{ itemHrid: REFINED, count: 1 }],
                    inputItems: [{ itemHrid: '/items/shard', count: 10 }],
                    upgradeItemHrid: CAPE,
                },
            },
        };
        const run = async (capeFallbacks) => {
            ctx.priceMap = { '/items/shard:0': 100, '/items/shard:0_ask': 100, '/items/shard:0_bid': 100 };
            ctx.recipes = refinedData.actionDetailMap;
            ctx.capes = new Set([REFINED]);
            const partial = new Set();
            const [value] = await calculateItemValueBatch(
                [{ itemHrid: REFINED, enhancementLevel: 5, count: 1 }],
                ctx.priceMap,
                { useHighEnhancementCost: false, minLevel: 99, enhancementParams: params, capeFallbacks },
                refinedData,
                partial
            );
            terminateItemValueWorkerPool();
            return { value, partial: partial.has(0) };
        };

        // Mirror at 750k: the main thread's bill is the base and the refinement together
        expect(await run({ [REFINED]: { price: 751_000, partial: false } })).toEqual({
            value: 751_000,
            partial: false,
        });
        // Zero: the refinement alone, flagged partial
        expect(await run({ [REFINED]: { price: 1_000, partial: true } })).toEqual({ value: 1_000, partial: true });
    });

    test('a cape is costed on the shipped own bench, not the batch simulator bench', async () => {
        const OWN = { enhancingLevel: 140, toolBonus: 30, blessedTeaBonus: 0, guzzlingBonus: 1 };
        const SIM = { enhancingLevel: 20, toolBonus: 0, blessedTeaBonus: 0, guzzlingBonus: 1 };
        // A cape the path can price (coins only), so the bench decides the figure
        const pricedData = {
            itemDetailMap: {
                [CAPE]: {
                    itemLevel: 10,
                    enhancementCosts: [{ itemHrid: '/items/coin', count: 5000 }],
                    protectionItemHrids: [],
                },
            },
            actionDetailMap: {},
        };
        const costWith = async (enhancementParams, capeParams) => {
            ctx.priceMap = {};
            ctx.recipes = {};
            ctx.capes = new Set([CAPE]);
            ctx.assumedBases = new Set([CAPE]);
            const [value] = await calculateItemValueBatch(
                [{ itemHrid: CAPE, enhancementLevel: 8, count: 1 }],
                {},
                { useHighEnhancementCost: false, minLevel: 99, enhancementParams, capeParams },
                pricedData
            );
            terminateItemValueWorkerPool();
            return value;
        };

        const onOwn = await costWith(OWN, null);
        const onSim = await costWith(SIM, null);
        expect(onOwn).toBeLessThan(onSim);
        // Simulator bench in the batch, own bench shipped for capes: the cape is valued on its own
        expect(await costWith(SIM, OWN)).toBeCloseTo(onOwn, 6);
    });

    test('on "nothing" the value is 0 but flagged partial, as on the main thread', async () => {
        ctx.capeBase = 0;
        expect(await fallback()).toEqual({ value: 0, partial: true });
    });
});
