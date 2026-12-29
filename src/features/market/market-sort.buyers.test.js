/** @vitest-environment happy-dom
 *
 * The alchemy sorts put real buyers first and hold hourly figures to what the market trades.
 *
 * The buyer rule, the hour bound and the display cap are the real ones; only the calculators, the books and the
 * market's daily volumes are stood in.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: {},
    listeners: {},
    // itemHrid → { coinify, decompose, transmute }
    answers: {},
    // the same, on a catalyst: `${hrid}|${catalyst}` → result
    onCatalyst: {},
    // output hrid → asking price / best buy offer
    asks: {},
    bids: {},
    sellSide: 'ask',
    mode: 'standard',
    // hrid → units traded a day; absent = nothing known
    volumes: {},
    measured: new Map(),
    lookups: [],
    onLookup: null,
    inventory: {},
    untradable: new Set(),
    plans: {},
    chains: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key],
        getSettingValue: (key, fallback = null) => game.settings[key] ?? fallback,
        setSettingValue: (key, value) => {
            game.settings[key] = value;
        },
        onSettingChange: (key, callback) => {
            (game.listeners[key] ||= []).push(callback);
            return () => {
                game.listeners[key] = game.listeners[key].filter((c) => c !== callback);
            };
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop(), isTradable: !game.untradable.has(hrid) }),
        getCurrentCharacterGameMode: () => game.mode,
        getCurrentCharacterId: () => 'char-1',
        getInventory: () =>
            Object.entries(game.inventory).map(([itemHrid, count]) => ({
                itemHrid,
                count,
                enhancementLevel: 0,
                itemLocationHrid: '/item_locations/inventory',
            })),
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        lastFetchTimestamp: 1000,
        on: () => {},
        off: () => {},
        isLoaded: () => true,
        getPrice: (hrid) => ({ ask: game.asks[hrid] ?? -1, bid: game.bids[hrid] ?? -1 }),
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: (context, side) => (side === 'sell' ? game.sellSide : 'ask'),
    getItemPrice: (hrid) => game.asks[hrid] ?? null,
    getItemPrices: () => null,
    getItemPriceInfo: (hrid) => ({
        price: game.asks[hrid] ?? null,
        source: game.asks[hrid] != null ? 'book' : null,
        estimated: false,
    }),
    isPriceEstimated: () => false,
    getModeBookSellPrice: (hrid) => game.asks[hrid] ?? null,
    withProfitPricingMode: (mode, fn) => fn(),
}));
vi.mock('./profit-calculator.js', () => ({ default: { calculateProfit: async () => null } }));
vi.mock('../actions/gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('./alchemy-profit-calculator.js', () => {
    let catalyst;
    const answer = (hrid, action) => {
        if (catalyst !== undefined) return game.onCatalyst[`${hrid}|${catalyst}`] ?? null;
        return game.answers[hrid]?.[action] ?? null;
    };
    return {
        default: {
            calculateCoinifyProfit: (hrid) => answer(hrid, 'coinify'),
            calculateDecomposeProfit: (hrid) => answer(hrid, 'decompose'),
            calculateTransmuteProfit: (hrid) => answer(hrid, 'transmute'),
            calculateCandidateResults: () => [],
            restrictedToCatalyst: (hrid, compute) => {
                catalyst = hrid;
                try {
                    return compute();
                } finally {
                    catalyst = undefined;
                }
            },
        },
    };
});
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const real = (await import('../planner/market-liquidity.js')).default;
    const volume = (hrid) =>
        game.volumes[hrid] === undefined ? null : { itemHrid: hrid, unitsPerDay: game.volumes[hrid], known: true };
    const market = {
        ...real,
        cachedDailyVolume: (hrid) => game.measured.get(hrid) ?? null,
        dailyVolume: async (hrid) => {
            game.lookups.push(hrid);
            await game.onLookup?.(hrid);
            const found = volume(hrid);
            if (found) game.measured.set(hrid, found);
            return found ?? { itemHrid: hrid, unitsPerDay: 0, known: false };
        },
    };
    return { ...(await importOriginal()), marketLiquidity: () => market };
});
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteClockPlan: (plain) => game.plans[plain.itemHrid] ?? { status: 'noFigure' },
}));
vi.mock('../../utils/decompose-chain-value.js', () => ({
    decomposeChain: (hrid) => game.chains[hrid] ?? null,
    clearDecomposeChainCaches: () => {},
}));

const { default: marketSort } = await import('./market-sort.js');

const GRAY = 'rgba(150, 150, 150, 0.8)';
const item = (name) => `/items/${name}`;

/**
 * A calculator result: one action an input, `perHour` actions an hour of it, one output.
 * @param {string} name - Input
 * @param {number} profit - Profit per hour
 * @param {Object} [options]
 */
function result(name, profit, { out = `${name}_out`, perHour = 1, price, used = 100, ...more } = {}) {
    const each = price ?? game.asks[item(out)] ?? Math.abs(profit) / perHour;
    return {
        itemHrid: item(name),
        actionType: 'transmute',
        actionsPerHour: used,
        successRate: 1,
        profitPerHour: profit,
        profitPerAction: profit / used,
        requirementCosts: [{ itemHrid: item(name), count: 1, price: 1 }],
        dropRevenues: [{ itemHrid: item(out), dropsPerHour: perHour, price: each, revenuePerHour: each * perHour }],
        winningCatalystHrid: null,
        ...more,
    };
}

/** An item whose one output lists at `ask` (its revenue the profit, by default) and is bid at 90% of it, or `bid` */
function sells(name, profit, options_ = {}) {
    const ask = options_.ask ?? Math.abs(profit) / (options_.perHour ?? 1);
    const { bid = ask * 0.9, ask: _ask, ...options } = options_;
    game.asks[item(`${name}_out`)] = ask;
    if (bid !== null) game.bids[item(`${name}_out`)] = bid;
    game.answers[item(name)] = { transmute: result(name, profit, options) };
}

function grid(names) {
    document.body.innerHTML = `<div class="MarketplacePanel_marketItems__a">${names
        .map((name) => `<div class="Item_itemContainer__b"><svg><use href="/s.svg#${name}"></use></svg></div>`)
        .join('')}</div>`;
    return document.body.firstElementChild;
}
const order = (container) =>
    [...container.children].map((tile) => tile.querySelector('use').getAttribute('href').split('#')[1]);
const badge = (container, name) =>
    [...container.children]
        .find((tile) => tile.innerHTML.includes(`#${name}"`))
        .querySelector('.toolasha-profit-indicator');

async function sort(names, mode = 'alchemyProfitPerHour') {
    const container = grid(names);
    marketSort.sortMode = mode;
    await marketSort.sortByProfitability();
    return container;
}

beforeEach(() => {
    marketSort.disable();
    Object.assign(game, {
        settings: { marketSort: true, market_pooledHistory: true },
        listeners: {},
        answers: {},
        onCatalyst: {},
        asks: {},
        bids: {},
        sellSide: 'ask',
        mode: 'standard',
        volumes: {},
        measured: new Map(),
        lookups: [],
        onLookup: null,
        inventory: {},
        untradable: new Set(),
        plans: {},
        chains: {},
    });
    marketSort.sortButton = null;
    marketSort.sortDirection = 'desc';
    marketSort.hasSorted = false;
    marketSort.hasCapturedOrder = false;
    marketSort.originalOrder = [];
});

describe('real buyers first', () => {
    test('a planet item resting on a rare output nobody bids on ranks under a modest sale, in gray', async () => {
        // +36.4B an hour, nearly all of it a rare drop at an asking price with no buy offer
        sells('planet', 36_400_000_000, { ask: 364_000_000_000, bid: null, perHour: 0.1 });
        sells('stone', 200_000);

        const container = await sort(['planet', 'stone']);

        expect(order(container)).toEqual(['stone', 'planet']);
        expect(badge(container, 'planet').textContent).toBe('+36.4B');
        expect(badge(container, 'planet').style.color).toBe(GRAY);
        expect(badge(container, 'planet').title).toContain('no buy offers');
        expect(badge(container, 'stone').style.color).not.toBe(GRAY);
        expect(badge(container, 'stone').title).not.toContain('Buy offers');
    });

    test('the same item in the retransmute sort, its volume known: the figure drops as well', async () => {
        sells('planet', 36_400_000_000, { ask: 364_000_000_000, bid: null, perHour: 0.1 });
        sells('stone', 200_000);
        // 2.4 a day traded, a quarter of it takeable: 0.025 an hour of the 0.1 made
        game.volumes[item('planet_out')] = 2.4;
        game.volumes[item('planet')] = 1_000_000;

        const container = await sort(['planet', 'stone'], 'alchemyRetransmutePerHour');

        expect(order(container)).toEqual(['stone', 'planet']);
        expect(badge(container, 'planet').textContent).toBe('+9.1B');
        expect(badge(container, 'planet').style.color).toBe(GRAY);
        expect(badge(container, 'planet').title).toContain('vol-capped');
    });

    test('a thin buyer grays the tile and says what buyers pay', async () => {
        sells('thin', 900_000, { ask: 1000, bid: 100 });
        const container = await sort(['thin'], 'alchemyProfit');
        expect(badge(container, 'thin').style.color).toBe(GRAY);
        expect(badge(container, 'thin').title).toContain('buyers pay ');
    });

    test('backed, then unbacked, then loss, then no figure; ties keep the grid order; ascending keeps unbacked under', async () => {
        sells('loss', -500);
        sells('unbacked_loss', -900, { bid: 1 });
        sells('unbacked_big', 9_000_000, { bid: 10 });
        sells('unbacked_small', 1_000_000, { bid: 10 });
        sells('backed_big', 500_000);
        sells('twin_a', 400_000);
        sells('twin_b', 400_000);
        const names = [
            'none',
            'unbacked_loss',
            'loss',
            'unbacked_small',
            'twin_a',
            'unbacked_big',
            'twin_b',
            'backed_big',
        ];

        const container = await sort(names, 'alchemyProfit');
        expect(order(container)).toEqual([
            'backed_big',
            'twin_a',
            'twin_b',
            'unbacked_big',
            'unbacked_small',
            'loss',
            'unbacked_loss',
            'none',
        ]);
        expect(badge(container, 'loss').style.color).toBe('#F44336');

        marketSort.sortDirection = 'asc';
        await marketSort.sortByProfitability();
        expect(order(container)).toEqual([
            'loss',
            'twin_a',
            'twin_b',
            'backed_big',
            'unbacked_loss',
            'unbacked_small',
            'unbacked_big',
            'none',
        ]);
    });

    test('a backed action takes the tile from a richer one nobody would pay for', async () => {
        sells('book', 9_000_000, { bid: 10 });
        game.answers[item('book')].coinify = result('book', 100_000, { out: 'coin', price: 1 });
        const container = await sort(['book']);
        expect(badge(container, 'book').textContent).toBe('+100.0K');
        expect(badge(container, 'book').title.startsWith('coinify')).toBe(true);
    });

    test.each([
        ['a player who sells into buy offers', () => (game.sellSide = 'bid')],
        ['an Iron Cow', () => (game.mode = 'ironcow')],
    ])('%s needs no buyer', async (who, setUp) => {
        setUp();
        sells('planet', 9_000_000, { bid: null });
        sells('stone', 200_000);
        const container = await sort(['stone', 'planet']);
        expect(order(container)).toEqual(['planet', 'stone']);
        expect(badge(container, 'planet').style.color).not.toBe(GRAY);
    });

    test('a retransmute is judged on what the whole plan ends up selling', async () => {
        sells('book', 100_000);
        sells('other', 500_000);
        game.asks[item('final')] = 50_000;
        game.plans[item('book')] = {
            status: 'ok',
            differs: true,
            clockPerHour: 800_000,
            extraHours: 1,
            policy: [],
            sells: [{ itemHrid: item('final'), unitsPerHour: 2, sellValue: 49_000 }],
        };
        const container = await sort(['book', 'other'], 'alchemyRetransmutePerHour');
        expect(order(container)).toEqual(['other', 'book']);
        expect(badge(container, 'book').textContent).toBe('+800.0K');
        expect(badge(container, 'book').style.color).toBe(GRAY);
        expect(badge(container, 'book').title).not.toContain('Not capped by market volume');
    });
});

describe('hourly figures held to what the market trades', () => {
    test('a figure is capped, ordered by the capped value and says why', async () => {
        // 100 an hour made; the market trades 24 a day, and one character takes a quarter: 0.25 an hour
        sells('flood', 40_000_000, { perHour: 100 });
        sells('steady', 200_000);
        game.volumes[item('flood_out')] = 24;

        const container = await sort(['flood', 'steady']);

        expect(order(container)).toEqual(['steady', 'flood']);
        expect(badge(container, 'flood').textContent).toBe('+100.0K');
        expect(badge(container, 'flood').title).toContain('vol-capped');
    });

    test('an input the market cannot supply is buy-capped, and held stock lifts that', async () => {
        sells('rare_in', 1_000_000);
        game.volumes[item('rare_in')] = 4800; // 50 an hour of the 100 used
        let container = await sort(['rare_in']);
        expect(badge(container, 'rare_in').textContent).toBe('+500.0K');
        expect(badge(container, 'rare_in').title).toContain('buy-capped');

        game.inventory[item('rare_in')] = 100_000;
        container = await sort(['rare_in']);
        expect(badge(container, 'rare_in').textContent).toBe('+1.0M');
    });

    test('an input all but never traded has no hourly figure and sorts last', async () => {
        sells('never', 1_000_000);
        sells('steady', 200_000);
        game.volumes[item('never')] = 0;
        const container = await sort(['never', 'steady']);
        expect(order(container)).toEqual(['steady', 'never']);
        expect(badge(container, 'never').textContent).toBe('—');
        expect(badge(container, 'never').title).toContain('rarely sold');
    });

    test('unknown trades leave the figure whole and say so', async () => {
        sells('mystery', 1_000_000);
        const container = await sort(['mystery']);
        expect(badge(container, 'mystery').textContent).toBe('+1.0M');
        expect(badge(container, 'mystery').title).toContain('volume not known yet');
    });

    test('volumes are read once a sort, in one batch, and never for a loss or the per-action sort', async () => {
        sells('flood', 40_000_000, { perHour: 100 });
        sells('loss', -500);
        game.volumes[item('flood_out')] = 24;
        game.volumes[item('flood')] = 1_000_000;

        await sort(['flood', 'loss'], 'alchemyProfit');
        expect(game.lookups).toEqual([]);

        await sort(['flood', 'flood', 'loss']);
        expect(game.lookups.filter((hrid) => hrid === item('flood_out'))).toHaveLength(1);
        expect(game.lookups.some((hrid) => hrid.includes('loss'))).toBe(false);
        game.lookups = [];
        await marketSort.sortByProfitability();
        expect(game.lookups).not.toContain(item('flood_out'));
    });

    test.each([
        ['the cap off', () => (game.settings.profitCalc_liquidityCap = false)],
        ['an Iron Cow', () => (game.mode = 'ironcow')],
    ])('with %s the full figure shows and nothing is looked up', async (name, setUp) => {
        setUp();
        sells('flood', 40_000_000, { perHour: 100 });
        game.volumes[item('flood_out')] = 24;
        const container = await sort(['flood']);
        expect(badge(container, 'flood').textContent).toBe('+40.0M');
        expect(game.lookups).toEqual([]);
    });

    test('the share setting moves the cap on the next sort', async () => {
        sells('flood', 40_000_000, { perHour: 100 });
        game.volumes[item('flood_out')] = 24;
        let container = await sort(['flood']);
        expect(badge(container, 'flood').textContent).toBe('+100.0K');
        game.settings.profitCalc_liquidityShare = 100;
        container = await sort(['flood']);
        expect(badge(container, 'flood').textContent).toBe('+400.0K');
    });

    test('a catalyst the market cannot supply gives way to going without', async () => {
        sells('book', 1_000_000, {
            winningCatalystHrid: item('catalyst_of_transmutation'),
            catalystCost: { itemHrid: item('catalyst_of_transmutation'), price: 10, costPerHour: 1000 },
        });
        game.onCatalyst[`${item('book')}|null`] = result('book', 700_000);
        game.volumes[item('catalyst_of_transmutation')] = 96; // 1 an hour of the 100 used
        const container = await sort(['book']);
        expect(badge(container, 'book').textContent).toBe('+700.0K');
        expect(badge(container, 'book').title).toContain('No catalyst used');
    });

    test('retransmuting the market leaves no better than selling is dropped', async () => {
        sells('book', 500_000);
        game.asks[item('final')] = 7100;
        game.bids[item('final')] = 7000;
        game.plans[item('book')] = {
            status: 'ok',
            differs: true,
            clockPerHour: 800_000,
            extraHours: 0,
            policy: [],
            sells: [{ itemHrid: item('final'), unitsPerHour: 100, sellValue: 7000 }],
        };
        game.volumes[item('final')] = 24;
        const container = await sort(['book'], 'alchemyRetransmutePerHour');
        expect(badge(container, 'book').textContent).toBe('+500.0K');
        expect(badge(container, 'book').title.startsWith('transmute —')).toBe(true);
    });

    test('a decompose chain is capped on its end items and judged on their buyers', async () => {
        const chain = (hrid, netPerHour, out) => ({
            netPerHour,
            seconds: 36,
            terminals: [{ itemHrid: item(out), expected: 1, value: netPerHour / 100 }],
            itemHrid: hrid,
        });
        game.asks[item('dust')] = 408_000;
        game.asks[item('scrap')] = 2040;
        game.bids[item('scrap')] = 2000;
        game.chains[item('sword')] = chain(item('sword'), 40_000_000, 'dust');
        game.chains[item('axe')] = chain(item('axe'), 200_000, 'scrap');
        game.volumes[item('dust')] = 24;

        const container = await sort(['sword', 'axe'], 'decomposeChainPerHour');

        expect(order(container)).toEqual(['axe', 'sword']);
        expect(badge(container, 'sword').textContent).toBe('+100.0K');
        expect(badge(container, 'sword').style.color).toBe(GRAY);
        expect(badge(container, 'sword').title).toContain('vol-capped');
    });

    test('a sort superseded while volumes are read gives the button back at once and draws nothing', async () => {
        sells('flood', 40_000_000, { perHour: 100 });
        const labels = [];
        marketSort.sortButton = document.createElement('button');
        const container = grid(['flood']);
        marketSort.sortMode = 'alchemyProfitPerHour';
        game.onLookup = () => {
            labels.push(marketSort.sortButton.textContent);
            marketSort.clearCaches();
            return new Promise(() => {});
        };

        await marketSort.handleSortClick();

        expect(labels[0]).toMatch(/^Checking volume 0\/\d+$/);
        expect(marketSort.isSorting).toBe(false);
        expect(marketSort.hasSorted).toBe(false);
        expect(badge(container, 'flood')).toBeNull();
    });
});
